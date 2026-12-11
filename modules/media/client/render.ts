import { drawExport, drawnSize, JPEG_QUALITY, THUMBNAIL_QUALITY, THUMBNAIL_WIDTH } from "@open-workspace/media-contracts/draw";
import {
  identity, MAX_INLINE_BYTES,
  type ImageContent, type ImageSize, type InlineImageDocument, type InlineSource, type SourceType,
} from "@open-workspace/media-contracts/image";
import { animated, MAX_PIXELS, MAX_SIDE, sniffed, type PictureRefusal } from "@open-workspace/media-contracts/pictures";

/*
 * Pixels, in the browser: reading an uploaded picture for an image file, drawing the file's result, and writing
 * that result out as PNG or JPEG. The rules of the frame are in the contract; this file only draws by them. Where the
 * picture's bytes are kept, in a part of the file or inside its content, is decided by the editor (editor.tsx).
 */

/** Why a picture cannot become an image file: the reasons the server names too, and a page without one's limit of bytes. Each has a message (./make.ts). */
export type Refusal = PictureRefusal | "bytes";
export class ImportRefused extends Error {
  reason: Refusal;
  constructor(reason: Refusal) { super(reason); this.reason = reason; }
}

/** A vector picture is drawn once, at least this long on its longer side, so that it stays sharp when cut. */
const VECTOR_SIDE = 2048;

function toBase64(bytes: Uint8Array) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** The bytes a version 1 file keeps inside its content, as the browser decodes them. */
export function sourceBlob(source: InlineSource) {
  const text = atob(source.data), bytes = new Uint8Array(text.length);
  for (let at = 0; at < text.length; at++) bytes[at] = text.charCodeAt(at);
  return new Blob([bytes], { type: source.type });
}

const canvasOf = (size: ImageSize) => Object.assign(document.createElement("canvas"), size);
const blobOf = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | undefined>((resolve) => canvas.toBlob((blob) => resolve(blob ?? undefined), type, quality));

/** A vector picture drawn to pixels: an image file keeps pixels, so an SVG is no longer a vector once it is edited. */
async function rasterized(bytes: Uint8Array<ArrayBuffer>) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "image/svg+xml" }));
  try {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    // A picture that names no size of its own is given a square of the least side.
    const width = picture.naturalWidth || VECTOR_SIDE, height = picture.naturalHeight || VECTOR_SIDE;
    const scale = Math.max(1, VECTOR_SIDE / Math.max(width, height));
    const canvas = canvasOf({ width: Math.round(width * scale), height: Math.round(height * scale) });
    canvas.getContext("2d")?.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const blob = await blobOf(canvas, "image/png");
    if (!blob) throw new ImportRefused("decode");
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    throw error instanceof ImportRefused ? error : new ImportRefused("decode");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** An uploaded picture as an image file keeps it: its bytes, their type, and its upright size in pixels. */
export interface Picture {
  bytes: Uint8Array<ArrayBuffer>;
  type: SourceType;
  size: ImageSize;
  /** Whether the bytes were drawn from a vector picture, and so are not the upload's own. */
  drawn: boolean;
}

/**
 * An uploaded picture checked and read for a new image file: its bytes as they are, or an SVG drawn to PNG once.
 * `inline` says that the content will carry the bytes, which a page without a server does, and limits them.
 */
export async function importImage(file: Blob, inline = false): Promise<Picture> {
  let bytes = new Uint8Array(await file.arrayBuffer());
  let type = sniffed(bytes);
  // A TIFF or a HEIC becomes a PNG on the workspace server before an editor sees it (./make.ts).
  if (type === "image/heic") throw new ImportRefused("heic");
  if (!type || type === "image/gif" || type === "image/tiff") throw new ImportRefused("type");
  if (animated(bytes)) throw new ImportRefused("animated");
  const drawn = type === "image/svg+xml";
  if (type === "image/svg+xml") {
    bytes = await rasterized(bytes);
    type = "image/png";
  }
  if (inline && bytes.length > MAX_INLINE_BYTES) throw new ImportRefused("bytes");
  const kept: SourceType = type;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: kept }));
  } catch {
    throw new ImportRefused("decode");
  }
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  if (size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > MAX_PIXELS) throw new ImportRefused("large");
  return { bytes, type: kept, size, drawn };
}

/** A picture's bytes, to be kept as a part of its image file. */
export const pictureBlob = (picture: Picture) => new Blob([picture.bytes], { type: picture.type });

/** A picture as version 1 keeps it, inside the content: what a page without a server writes, where files own no parts. */
export const inlineDocument = (picture: Picture): InlineImageDocument =>
  ({ version: 1, source: { type: picture.type, data: toBase64(picture.bytes), ...picture.size }, transform: identity(picture.size) });

/** The source's pixels, upright: the browser applies the orientation a camera wrote into the picture. */
export const decoded = (bytes: Blob) => createImageBitmap(bytes);

/** Draws the result at its own size or no wider than `width`, as the picture renderer on the server does (contracts/draw.ts). */
function drawn(document: ImageContent, picture: CanvasImageSource, opaque: boolean, width?: number) {
  const size = drawnSize(document.transform, width), canvas = canvasOf(size), context = canvas.getContext("2d");
  if (!context) return undefined;
  drawExport<CanvasImageSource>(context, picture, document.source, document.transform, size, opaque);
  return canvas;
}

/**
 * The result at its own size, as PNG, which keeps transparency, or as JPEG on white, which has none. It says of a
 * model's part in it what `source`, the bytes of the picture it is drawn from, says (BP65).
 */
export async function exported(document: ImageContent, picture: CanvasImageSource, type: "image/png" | "image/jpeg", source: Blob) {
  const canvas = drawn(document, picture, type === "image/jpeg"), made = canvas && await blobOf(canvas, type, JPEG_QUALITY);
  if (!made) return made;
  const { originKept } = await import("@open-workspace/media-contracts/provenance");
  return new Blob([originKept(new Uint8Array(await source.arrayBuffer()), new Uint8Array(await made.arrayBuffer()), type) as BlobPart], { type });
}

/** A small picture of the result for file lists, as Drive makes one of an uploaded picture. */
export const thumbnail = (document: ImageContent, picture: CanvasImageSource) =>
  drawn(document, picture, false, THUMBNAIL_WIDTH)?.toDataURL("image/webp", THUMBNAIL_QUALITY) ?? "";
