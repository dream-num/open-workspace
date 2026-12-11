import { inflateSync } from "node:zlib";
import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import { drawExport, drawnSize, JPEG_QUALITY, THUMBNAIL_QUALITY } from "@open-workspace/media-contracts/draw";
import { animated, pictureHeader, sniffed, upright, type PictureOrder, type PictureRefusal } from "@open-workspace/media-contracts/pictures";

/*
 * One picture drawn, in a process of its own (pictures.ts starts it and ends it): the bytes arrive on standard input
 * and the drawn picture leaves on standard output, after the source's upright size in two 32-bit numbers. A picture
 * refused ends the process with code 3 and the reason on standard output. The process is given an empty environment
 * and lives for one picture, so what a hostile file does to a decoder ends with it.
 */

export const REFUSED = 3;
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

/** The pixels of a TIFF's one page, as RGBA. Compressed strips are measured before anything inflates them whole. */
async function tiffPixels(bytes: Buffer, within: (size: { width: number; height: number }) => void) {
  const { default: UTIF } = await import("utif2");
  const file = new Uint8Array(bytes).buffer;
  // A page states its sides; a reduced copy of it (NewSubfileType, bit 0) is the thumbnail a program kept beside it.
  const pages = UTIF.decode(file).filter((page) => page.t256 && page.t257 && !(Number((page.t254 as ArrayLike<number> | undefined)?.[0] ?? 0) & 1));
  if (!pages.length) throw new Refused("decode");
  // Only its first page would be kept, as only the first frame of a moving picture would.
  if (pages.length > 1) throw new Refused("pages");
  const [page] = pages, number = (tag: string, otherwise: number) => Number((page[tag] as ArrayLike<number> | undefined)?.[0] ?? otherwise);
  const size = { width: number("t256", 0), height: number("t257", 0) };
  within(size);
  const compression = number("t259", 1);
  if (compression === 8 || compression === 32946) {
    const tiled = page.t322 !== undefined;
    const across = tiled ? number("t322", size.width) : size.width, down = tiled ? number("t323", size.height) : Math.min(number("t278", size.height), size.height);
    within({ width: across, height: down });
    const bits = number("t258", 1), samples = number("t277", 1);
    const most = (Math.ceil(across * bits * samples / 8) + 1) * down + 1024;
    const starts = (page.t324 ?? page.t273 ?? []) as ArrayLike<number>, lengths = (page.t325 ?? page.t279 ?? []) as ArrayLike<number>;
    // No honest page has more pieces than rows, one set for each sample at the most.
    if (starts.length > (size.height + Math.ceil(size.width / across) * Math.ceil(size.height / down)) * samples) throw new Refused("decode");
    for (let index = 0; index < starts.length; index++) inflateSync(bytes.subarray(starts[index], starts[index] + (lengths[index] ?? 0)), { maxOutputLength: most });
  }
  UTIF.decodeImage(file, page);
  within(page);
  return { width: page.width, height: page.height, data: UTIF.toRGBA8(page) };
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

async function draw(bytes: Buffer, { order, maxSide, maxPixels, turned }: Job) {
  const { createCanvas, ImageData, loadImage } = await import("@napi-rs/canvas");
  const within = ({ width, height }: { width: number; height: number }) => {
    if (width > maxSide || height > maxSide || width * height > maxPixels) throw new Refused("large");
  };
  const type = sniffed(bytes);
  if (type === "image/heic") throw new Refused("heic");
  if (!type || type === "image/gif" || type === "image/svg+xml") throw new Refused("type");
  if (animated(bytes)) throw new Refused("animated");
  const header = pictureHeader(bytes);
  if (!header) throw new Refused("decode");
  // Before a single pixel is decoded: what the header promises is what a decoder sets memory aside for.
  within(header.size);

  let picture: Canvas | Image;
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
    picture = header.orientation === 1 ? coded : righted(header.orientation, coded, (context) => context.drawImage(coded, 0, 0));
  } else {
    const decoded = await loadImage(type === "image/webp" ? withoutWebpExif(bytes) : bytes);
    within(decoded);
    // The orientation of a JPEG and an AVIF is applied by the decoder; a PNG's is not, and a browser applies it.
    picture = type === "image/png" && header.orientation !== 1 && !turned ? righted(header.orientation, decoded, (context) => context.drawImage(decoded, 0, 0)) : decoded;
  }
  const own = { width: picture.width, height: picture.height };
  // As in the editor, which draws the picture at the size its content states.
  const source = order.source ?? own;
  within(source);
  const transform = order.transform ?? { turns: 0 as const, angle: 0, frame: { cx: source.width / 2, cy: source.height / 2, ...source } };
  within(transform.frame);
  const size = drawnSize(transform, order.width), canvas = createCanvas(size.width, size.height);
  drawExport(canvas.getContext("2d") as never, picture as never, source, transform, size, order.type === "image/jpeg");
  const result = order.type === "image/png" ? await canvas.encode("png")
    : order.type === "image/jpeg" ? await canvas.encode("jpeg", Math.round(JPEG_QUALITY * 100)) : await canvas.encode("webp", Math.round(THUMBNAIL_QUALITY * 100));
  return { own, result };
}

const told = (data: Uint8Array | string) => new Promise<void>((resolve) => process.stdout.write(data, () => resolve()));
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
