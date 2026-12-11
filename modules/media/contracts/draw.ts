/*
 * How an image file's result is drawn on a 2D canvas, by the four steps the content states (./image.ts). The page
 * draws with it on the browser's canvas, and the picture renderer (services/covers) with it on a Skia canvas of its
 * own, so both run the same calls and give the same picture. It names nothing of a browser or of Node, and imports
 * nothing but types, so that a service outside the workspace's install can load it as it is.
 */
import type { ImageSize, ImageTransform } from "./image.ts";

/** What the drawing asks of a canvas' 2D context: the browser's and the renderer's both have it. */
export interface DrawContext<Picture> {
  save(): void;
  restore(): void;
  scale(x: number, y: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(picture: Picture, x: number, y: number, width: number, height: number): void;
  fillStyle: unknown;
  imageSmoothingQuality: unknown;
}

/** The quality a result is written with as JPEG, from 0 to 1. */
export const JPEG_QUALITY = 0.92;
/** The width of the small picture of a result that file lists show, in pixels, and its quality as WebP. */
export const THUMBNAIL_WIDTH = 416, THUMBNAIL_QUALITY = 0.72;

const turnedSides = ({ width, height }: ImageSize, turns: number): ImageSize => turns % 2 ? { width: height, height: width } : { width, height };

/** Draws the picture after its quarter turns, its top left at the origin. */
export function drawPicture<Picture>(context: DrawContext<Picture>, picture: Picture, source: ImageSize, turns: number) {
  const size = turnedSides(source, turns);
  context.save();
  context.translate(size.width / 2, size.height / 2);
  context.rotate(-turns * Math.PI / 2);
  context.drawImage(picture, -source.width / 2, -source.height / 2, source.width, source.height);
  context.restore();
}

/** Draws the result, `scale` canvas pixels to a source pixel, its top left at the origin. */
export function drawResult<Picture>(context: DrawContext<Picture>, picture: Picture, source: ImageSize, transform: ImageTransform, scale: number) {
  const { frame } = transform;
  context.save();
  context.scale(scale, scale);
  context.translate(frame.width / 2, frame.height / 2);
  context.rotate(transform.angle * Math.PI / 180);
  context.translate(-frame.cx, -frame.cy);
  drawPicture(context, picture, source, transform.turns);
  context.restore();
}

/**
 * The size a result is drawn at: its own, or no wider than `width` in the same proportion. The same numbers on both
 * sides, down to the rounding.
 */
export function drawnSize(transform: ImageTransform, width?: number): ImageSize {
  const whole = { width: Math.max(1, Math.round(transform.frame.width)), height: Math.max(1, Math.round(transform.frame.height)) };
  const scale = width === undefined ? 1 : Math.min(1, width / whole.width);
  return scale === 1 ? whole : { width: Math.max(1, Math.round(whole.width * scale)), height: Math.max(1, Math.round(whole.height * scale)) };
}

/** A rectangle of a picture, in its pixels, from its top left. */
export interface ImageArea extends ImageSize { x: number; y: number }

/** Where a picture lies on a canvas when it is scaled to fit it, whole and centred. */
export function placed(size: ImageSize, canvas: ImageSize): ImageArea {
  const scale = Math.min(canvas.width / size.width, canvas.height / size.height), width = size.width * scale, height = size.height * scale;
  return { x: (canvas.width - width) / 2, y: (canvas.height - height) / 2, width, height };
}

/** Draws the whole canvas of an export: on white for a type without transparency, the result scaled to `size`. */
export function drawExport<Picture>(context: DrawContext<Picture>, picture: Picture, source: ImageSize, transform: ImageTransform, size: ImageSize, opaque: boolean) {
  if (opaque) {
    context.fillStyle = "#fff";
    context.fillRect(0, 0, size.width, size.height);
  }
  context.imageSmoothingQuality = "high";
  drawResult(context, picture, source, transform, size.width / transform.frame.width);
}
