import { Socket } from "node:net";
import { inflateSync } from "node:zlib";
import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import { drawExport, drawnSize, drawResult, JPEG_QUALITY, placed, THUMBNAIL_QUALITY } from "@open-workspace/media-contracts/draw";
import { animated, pictureHeader, sniffed, upright, type PictureOrder, type PictureRefusal } from "@open-workspace/media-contracts/pictures";

/*
 * One picture drawn, in a process of its own (pictures.ts starts it and ends it): the bytes arrive on standard input
 * and the drawn picture leaves on a pipe of its own, after the source's upright size in two 32-bit numbers. A picture
 * refused ends the process with code 3 and the reason on that pipe. Standard output is nobody's: a library may write to
 * it. The process is given an empty environment and lives for one picture, so what a hostile file does to a decoder
 * ends with it.
 */

export const REFUSED = 3;
/** The descriptor the result leaves on. */
const RESULT = 3;
interface Job {
  order: PictureOrder; maxSide: number; maxPixels: number;
  /** The pixels are upright already, whatever orientation the file still states: what a HEIC reader wrote (heic.ts). */
  turned?: boolean;
}
class Refused extends Error {
  readonly reason: PictureRefusal;
  constructor(reason: PictureRefusal) { super(reason); this.reason = reason; }
}

async function input() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Whether the TIFF library turns samples of these kinds into colors. It passes over whatever it does not know and
 * leaves it black or transparent, so only what it was seen to draw is let through: white or black for zero, RGB, a
 * palette and CMYK.
 */
function drawable(photometric: number, bits: number, samples: number) {
  if (photometric === 0) return samples === 1 && [1, 4, 8, 16].includes(bits);
  if (photometric === 1) return bits === 8 || (samples === 1 && [1, 2, 16, 32].includes(bits));
  if (photometric === 2) return bits === 8 ? samples >= 3 : (bits === 16 || bits === 32) && (samples === 3 || samples === 4);
  if (photometric === 3) return bits === 8 || (samples === 1 && [1, 2, 4].includes(bits));
  return photometric === 5 && bits === 8 && samples >= 4;
}

/** PackBits undone: runs of the bytes that follow, or of one byte repeated. Stops at `most`. */
function unpacked(packed: Uint8Array, most: number) {
  const out = new Uint8Array(most);
  let at = 0, to = 0;
  while (at < packed.length && to < most) {
    const count = (packed[at++] << 24) >> 24;
    if (count >= 0) {
      const run = packed.subarray(at, at + Math.min(count + 1, most - to));
      out.set(run, to);
      to += run.length;
      at += count + 1;
    } else if (count !== -128 && at < packed.length) {
      out.fill(packed[at++], to, to + 1 - count);
      to = Math.min(most, to + 1 - count);
    }
  }
  return out.subarray(0, to);
}

/**
 * The pixels of a TIFF's one page, as RGBA. The library takes a compression or a color it does not know, and rows that
 * are not there, as done, so each is checked here first. Pieces that are deflated or in PackBits are handed to it as plain rows,
 * and those and plain ones are as long as they have to be; LZW, fax and JPEG are its own to undo.
 */
async function tiffPixels(bytes: Buffer, within: (size: { width: number; height: number }) => void) {
  const { default: UTIF } = await import("utif2");
  // It looks here for a converter of inks it does not bring, and uses its own when there is none.
  Object.assign(globalThis, { window: {} });
  type List = ArrayLike<number> | undefined;
  // A page states its sides; a reduced copy of it (NewSubfileType, bit 0) is the thumbnail a program kept beside it.
  const pages = UTIF.decode(new Uint8Array(bytes).buffer).filter((page) => page.t256 && page.t257 && !(Number((page.t254 as List)?.[0] ?? 0) & 1));
  const refuse = (): never => { throw new Refused("decode"); };
  if (!pages.length) refuse();
  // Only its first page would be kept, as only the first frame of a moving picture would.
  if (pages.length > 1) throw new Refused("pages");
  const [page] = pages, list = (tag: string) => page[tag] as List, number = (tag: string, otherwise: number) => Number(list(tag)?.[0] ?? otherwise);
  const size = { width: number("t256", 0), height: number("t257", 0) };
  within(size);
  if (!size.width || !size.height) refuse();

  const little = bytes[0] === 0x49, compression = number("t259", 1), photometric = number("t262", -1), bits = number("t258", 1), samples = number("t277", 1);
  const jpeg = compression === 7, fax = compression === 3 || compression === 4, deflated = compression === 8 || compression === 32946, zipped = deflated || compression === 5;
  if (![1, 3, 4, 5, 7, 8, 32773, 32946].includes(compression)) refuse();
  if (jpeg ? bits !== 8 || samples !== 3 || photometric !== 6 : !drawable(photometric, bits, samples)) refuse();
  if (fax && (bits !== 1 || samples !== 1)) refuse();
  // Samples each in a plane of its own, of different lengths, signed or of half precision.
  if (samples > 1 && number("t284", 1) !== 1) refuse();
  if (Array.from({ length: Math.min(samples, list("t258")?.length ?? 1) }, (_, at) => Number(list("t258")?.[at] ?? 1)).some((each) => each !== bits)) refuse();
  if (number("t339", 1) !== (bits === 32 ? 3 : 1) || (bits === 32 && !little)) refuse();
  // Differences between neighbours are undone for whole bytes; those of floating numbers are not, nor bits from the right.
  const predictor = number("t317", 1);
  if (predictor !== 1 && !(predictor === 2 && zipped && (bits === 8 || bits === 16))) refuse();
  if (number("t266", 1) !== 1 && !fax) refuse();
  if (photometric === 3 && (list("t320")?.length ?? 0) < 3 * 2 ** bits) refuse();

  const tiled = page.t322 !== undefined;
  const across = tiled ? number("t322", 0) : size.width, down = tiled ? number("t323", 0) : Math.min(number("t278", size.height), size.height);
  if (!across || !down) refuse();
  within({ width: across, height: down });
  const row = Math.ceil(across * bits * samples / 8), starts = list(tiled ? "t324" : "t273"), lengths = list(tiled ? "t325" : "t279");
  const count = Math.ceil(size.width / across) * Math.ceil(size.height / down);
  if (!starts || !lengths || starts.length !== count || lengths.length !== count) return refuse();
  /** The rows of one piece: the last strip has only those that are left, a tile always all of its own. */
  const rows = (index: number) => tiled ? down : Math.min(down, size.height - index * down);
  // What is undone here is put behind the first bytes, which tell the library which end of a number comes first.
  const own = deflated || compression === 32773, places: number[] = [];
  const file = own ? new Uint8Array(8 + row * Array.from({ length: count }, (_, index) => rows(index)).reduce((sum, each) => sum + each, 0)) : new Uint8Array(bytes);
  if (own) file.set(bytes.subarray(0, 8));
  for (let index = 0; index < count; index++) {
    const start = starts[index], length = lengths[index], piece = bytes.subarray(start, start + length), wanted = row * rows(index);
    if (!length || piece.length !== length) refuse();
    if (jpeg) {
      const inner = pictureHeader(piece)?.size;
      if (inner?.width !== across || inner.height < rows(index) || inner.height > down) refuse();
    }
    if (compression === 1 && length < wanted) refuse();
    if (!own) continue;
    const out = deflated ? inflateSync(piece, { maxOutputLength: row * down + 1024 }) : unpacked(piece, wanted);
    if (out.length < wanted) refuse();
    places.push(8 + places.length * row * down);
    file.set(out.subarray(0, wanted), places[index]);
  }
  if (own) {
    page[tiled ? "t324" : "t273"] = places;
    page[tiled ? "t325" : "t279"] = places.map((_, index) => row * rows(index));
    page.t259 = [1];
  }
  UTIF.decodeImage(file.buffer, page);
  within(page);
  if (page.width !== size.width || page.height !== size.height) refuse();
  const data = UTIF.toRGBA8(page), extra = Number(list("t338")?.[0] ?? 0);
  // A sample beyond the colors is transparency only where the file says so.
  if (samples > (photometric === 5 ? 4 : 3) && extra !== 1 && extra !== 2) for (let at = 3; at < data.length; at += 4) data[at] = 255;
  return { ...size, data };
}

/** A WebP without its EXIF: a browser shows the picture as it is coded, and this decoder would turn it. */
function withoutWebpExif(bytes: Buffer) {
  if (bytes.toString("latin1", 12, 16) !== "VP8X") return bytes;
  const plain = Buffer.from(bytes);
  plain[20] &= ~0x08;
  for (let at = 12; at + 8 <= plain.length;) {
    if (plain.toString("latin1", at, at + 4) === "EXIF") plain.write("SKIP", at, "latin1");
    const length = plain.readUInt32LE(at + 4);
    at += 8 + length + length % 2;
  }
  return plain;
}

async function draw(body: Buffer, job: Job) {
  const { order, maxSide, maxPixels } = job, layers = order.over ?? [];
  const { createCanvas } = await import("@napi-rs/canvas");
  const within = ({ width, height }: { width: number; height: number }) => {
    if (width > maxSide || height > maxSide || width * height > maxPixels) throw new Refused("large");
  };
  // The layers' bytes follow the source's, so the last one's end the body.
  let next = body.length - layers.reduce((sum, layer) => sum + layer.bytes, 0);
  const picture = await open(body.subarray(0, next), within, job.turned);
  const pieces = layers.map((layer) => body.subarray(next, next += layer.bytes));
  const own = { width: picture.width, height: picture.height };
  // As in the editor, which draws the picture at the size its content states.
  const source = order.source ?? own;
  within(source);
  const transform = order.transform ?? { turns: 0 as const, angle: 0, frame: { cx: source.width / 2, cy: source.height / 2, ...source } };
  within(transform.frame);
  const size = order.canvas ?? drawnSize(transform, order.width);
  within(size);
  const canvas = createCanvas(size.width, size.height), context = canvas.getContext("2d");
  if (order.canvas) {
    const { x, y, width } = placed(transform.frame, size);
    context.imageSmoothingQuality = "high";
    context.translate(x, y);
    const scale = width / transform.frame.width;
    // What the frame leaves out is not drawn beside it: the model is sent what the person sees and no more.
    context.beginPath();
    context.rect(0, 0, transform.frame.width * scale, transform.frame.height * scale);
    context.clip();
    drawResult(context as never, picture as never, source, transform, scale);
  } else {
    drawExport(context as never, picture as never, source, transform, size, order.type === "image/jpeg");
  }
  context.resetTransform();
  for (const [index, layer] of layers.entries()) {
    const over = await open(pieces[index], within);
    const from = layer.from ?? { x: 0, y: 0, width: over.width, height: over.height }, { to, soft = 0 } = layer;
    if (!layer.replaces) {
      context.imageSmoothingQuality = "high";
      context.drawImage(over, from.x, from.y, from.width, from.height, to.x, to.y, to.width, to.height);
      continue;
    }
    // Drawn apart, on whole pixels: where it goes and how much of it, and the picture by that. The result gives up
    // exactly what the picture brings, so that what became see-through is, and a faded edge lies between the two.
    const left = Math.floor(to.x), top = Math.floor(to.y), across = Math.ceil(to.x + to.width) - left, down = Math.ceil(to.y + to.height) - top;
    within({ width: across, height: down });
    const share = createCanvas(across, down), sharing = share.getContext("2d"), piece = createCanvas(across, down), drawing = piece.getContext("2d");
    sharing.fillRect(0, 0, across, down);
    sharing.globalCompositeOperation = "destination-out";
    const fade = (x0: number, y0: number, x1: number, y1: number) => {
      const gradient = sharing.createLinearGradient(x0, y0, x1, y1);
      gradient.addColorStop(0, "rgba(0, 0, 0, 1)");
      gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
      sharing.fillStyle = gradient;
      sharing.fillRect(0, 0, across, down);
    };
    if (soft && left > 0) fade(0, 0, soft, 0);
    if (soft && top > 0) fade(0, 0, 0, soft);
    if (soft && left + across < size.width) fade(across, 0, across - soft, 0);
    if (soft && top + down < size.height) fade(0, down, 0, down - soft);
    drawing.imageSmoothingQuality = "high";
    // To the whole pixels around its place: a share of a pixel at the edge would let a line of the old picture through.
    drawing.drawImage(over, from.x, from.y, from.width, from.height, 0, 0, across, down);
    drawing.globalCompositeOperation = "destination-in";
    drawing.drawImage(share, 0, 0);
    context.globalCompositeOperation = "destination-out";
    context.drawImage(share, left, top);
    context.globalCompositeOperation = "lighter";
    context.drawImage(piece, left, top);
    context.globalCompositeOperation = "source-over";
  }
  const result = order.type === "image/png" ? await canvas.encode("png")
    : order.type === "image/jpeg" ? await canvas.encode("jpeg", Math.round(JPEG_QUALITY * 100)) : await canvas.encode("webp", Math.round(THUMBNAIL_QUALITY * 100));
  return { own, result };
}

/** A picture decoded and upright, once its header has been held to the limits. */
async function open(bytes: Buffer, within: (size: { width: number; height: number }) => void, turned?: boolean): Promise<Canvas | Image> {
  const { createCanvas, ImageData, loadImage } = await import("@napi-rs/canvas");
  const type = sniffed(bytes);
  if (type === "image/heic") throw new Refused("heic");
  if (!type || type === "image/gif" || type === "image/svg+xml") throw new Refused("type");
  if (animated(bytes)) throw new Refused("animated");
  const header = pictureHeader(bytes);
  if (!header) throw new Refused("decode");
  // Before a single pixel is decoded: what the header promises is what a decoder sets memory aside for.
  within(header.size);

  /** What was decoded as it is coded, turned upright by the orientation the file states. */
  const righted = (orientation: number, size: { width: number; height: number }, paint: (context: SKRSContext2D) => void) => {
    const canvas = orientation >= 5 ? createCanvas(size.height, size.width) : createCanvas(size.width, size.height), context = canvas.getContext("2d");
    upright(context, orientation, size);
    paint(context);
    return canvas;
  };
  if (type === "image/tiff") {
    const { width, height, data } = await tiffPixels(bytes, within);
    const coded = createCanvas(width, height);
    coded.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width, height), 0, 0);
    return header.orientation === 1 ? coded : righted(header.orientation, coded, (context) => context.drawImage(coded, 0, 0));
  }
  const decoded = await loadImage(type === "image/webp" ? withoutWebpExif(bytes) : bytes);
  within(decoded);
  // The orientation of a JPEG and an AVIF is applied by the decoder; a PNG's is not, and a browser applies it.
  return type === "image/png" && header.orientation !== 1 && !turned ? righted(header.orientation, decoded, (context) => context.drawImage(decoded, 0, 0)) : decoded;
}

const answer = new Socket({ fd: RESULT, readable: false, writable: true });
const told = (data: Uint8Array | string) => new Promise<void>((resolve) => answer.write(data, () => resolve()));
try {
  const { own, result } = await draw(await input(), JSON.parse(process.argv[2]) as Job);
  const size = Buffer.alloc(8);
  size.writeUInt32BE(own.width, 0);
  size.writeUInt32BE(own.height, 4);
  await told(size);
  await told(result);
} catch (error) {
  await told(error instanceof Refused ? error.reason : "decode");
  process.exitCode = REFUSED;
}
answer.end();
