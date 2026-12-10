/*
 * What is drawn on a picture before it is sent (CHAT-164): shapes in the picture's own pixels, a crop, and the steps
 * that can be undone. Everything here is plain data and arithmetic, so that it is tested without a canvas; render.ts
 * paints it.
 */

export type AnnotatorTool = "crop" | "rectangle" | "arrow" | "pen" | "text" | "mosaic";
export const ANNOTATOR_TOOLS: readonly AnnotatorTool[] = ["crop", "rectangle", "arrow", "pen", "text", "mosaic"];

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}

export type Shape =
  | { kind: "rectangle"; rect: Rect; color: string; width: number }
  | { kind: "arrow"; from: Point; to: Point; color: string; width: number }
  | { kind: "pen"; points: Point[]; color: string; width: number }
  | { kind: "text"; at: Point; text: string; color: string; size: number }
  | { kind: "mosaic"; rect: Rect };

export interface Annotation { shapes: Shape[]; crop?: Rect }
export interface AnnotationHistory { past: Annotation[]; present: Annotation; future: Annotation[] }

/** The five colours of the toolbar; the first is the one a new shape takes. */
export const ANNOTATOR_COLORS = ["#d93025", "#f9ab00", "#188038", "#1a73e8", "#202124"] as const;
/** The two line widths, as they look on the screen; a shape keeps the width in the picture's pixels. */
export const ANNOTATOR_WIDTHS = [3, 6] as const;
/** Text is drawn this many times as tall as a line is wide. */
export const TEXT_SIZE_PER_WIDTH = 6;
/** A drag shorter than this, in the picture's pixels, drew nothing. */
export const MIN_DRAG = 4;

export const startHistory = (): AnnotationHistory => ({ past: [], present: { shapes: [] }, future: [] });

export const commit = (history: AnnotationHistory, next: Annotation): AnnotationHistory =>
  ({ past: [...history.past, history.present], present: next, future: [] });

export function undo(history: AnnotationHistory): AnnotationHistory {
  const previous = history.past.at(-1);
  return previous ? { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future] } : history;
}

export function redo(history: AnnotationHistory): AnnotationHistory {
  const [next, ...rest] = history.future;
  return next ? { past: [...history.past, history.present], present: next, future: rest } : history;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The rectangle two corners span, in whole pixels and inside the picture, whichever way it was dragged. */
export function rectOf(a: Point, b: Point, bounds: Size): Rect {
  const left = Math.round(clamp(Math.min(a.x, b.x), 0, bounds.width)), top = Math.round(clamp(Math.min(a.y, b.y), 0, bounds.height));
  const right = Math.round(clamp(Math.max(a.x, b.x), 0, bounds.width)), bottom = Math.round(clamp(Math.max(a.y, b.y), 0, bounds.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export const tooSmall = (rect: Size) => rect.width < MIN_DRAG || rect.height < MIN_DRAG;

/** The three corners of an arrow's head at `to`, pointing away from `from`. */
export function arrowHead(from: Point, to: Point, width: number): [Point, Point, Point] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x), length = width * 4, spread = Math.PI / 7;
  return [
    to,
    { x: to.x - length * Math.cos(angle - spread), y: to.y - length * Math.sin(angle - spread) },
    { x: to.x - length * Math.cos(angle + spread), y: to.y - length * Math.sin(angle + spread) },
  ];
}

/** The side of a mosaic's blocks: coarse enough that text of ordinary size cannot be read back. */
export const mosaicBlock = (picture: Size) => Math.max(12, Math.round(Math.max(picture.width, picture.height) / 96));

/**
 * Replaces every block of RGBA pixels by its average, in place. What was there cannot be recovered from the result:
 * each block keeps one colour and nothing else of what it covered.
 */
export function pixelate(data: Uint8ClampedArray, width: number, height: number, block: number): void {
  for (let top = 0; top < height; top += block) {
    for (let left = 0; left < width; left += block) {
      const right = Math.min(left + block, width), bottom = Math.min(top + block, height);
      let red = 0, green = 0, blue = 0, alpha = 0, count = 0;
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const at = (y * width + x) * 4;
          red += data[at]!; green += data[at + 1]!; blue += data[at + 2]!; alpha += data[at + 3]!; count++;
        }
      }
      red = Math.round(red / count); green = Math.round(green / count); blue = Math.round(blue / count); alpha = Math.round(alpha / count);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const at = (y * width + x) * 4;
          data[at] = red; data[at + 1] = green; data[at + 2] = blue; data[at + 3] = alpha;
        }
      }
    }
  }
}

/** The part of the picture that is kept: the crop, or all of it. */
export const keptRect = (annotation: Annotation, picture: Size): Rect =>
  annotation.crop && !tooSmall(annotation.crop) ? annotation.crop : { x: 0, y: 0, width: picture.width, height: picture.height };

/** A name for a capture's file that sorts by time and is valid on every system: "Screenshot 2026-12-10 14.50.07.png". */
export function captureFileName(prefix: string, at: Date, extension: string): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${prefix} ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}.${extension}`;
}
