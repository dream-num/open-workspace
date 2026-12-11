/*
 * What a model is sent of an image file, and where its answer goes (P1.4). The picture a model changes is the result,
 * as a person sees it: turned, and cut to its frame, so that what they cut away is never sent. A model draws in a few
 * shapes only, so what it is sent is laid whole on a canvas of the nearest one, and what it answers is taken from the
 * same place of it.
 *
 * A change to a part sends the part with room around it, so that the model sees what it belongs to, and of the answer
 * only the part is kept: outside it every pixel stays as it was, whatever the model drew there.
 *
 * Every size and place here is in pixels of the result, its top left the origin. Pure functions, the same on both sides.
 */
import type { ImageArea } from "./draw.ts";
import { toPicture, type ImageSize, type ImageTransform } from "./image.ts";

/** The shapes a model is asked for, as the models module names them, and the size of the canvas it is sent for each. */
export const SHAPES = {
  square: { width: 1024, height: 1024 }, landscape: { width: 1536, height: 1024 }, portrait: { width: 1024, height: 1536 },
} as const;
export type Shape = keyof typeof SHAPES;

/** The longest side of a picture a model had a part in: what Google Pics offers as its largest, 4K. A larger result is made smaller. */
export const MAX_ASKED_SIDE = 4096;
/** The smallest side of a part a person or a program may name. */
export const MIN_AREA = 16;
/** The longest prompt, and the longest text written into a picture. */
export const MAX_PROMPT = 2000, MAX_TEXT = 300;
/** Room around a part, as a share of its longer side, and the least of it. */
const ROOM = 0.5, LEAST_ROOM = 64;

const ratio = ({ width, height }: ImageSize) => width / height;

/** The shape nearest to a picture's own. */
export function shapeOf(size: ImageSize): Shape {
  const own = Math.log(ratio(size));
  return (Object.keys(SHAPES) as Shape[]).reduce((best, shape) =>
    Math.abs(Math.log(ratio(SHAPES[shape])) - own) < Math.abs(Math.log(ratio(SHAPES[best])) - own) ? shape : best);
}

/** A part as it may be named of a result, or the reason it may not. A hair over the edge is cut off. */
export function checkedArea(result: ImageSize, value: unknown): { area: ImageArea } | { reason: string } {
  const given = value as Partial<ImageArea> | undefined;
  if (!given || ![given.x, given.y, given.width, given.height].every((side) => typeof side === "number" && Number.isFinite(side))) return { reason: "A part names its left, its top, its width and its height in pixels of the result." };
  const { x, y, width, height } = given as ImageArea;
  if (x < -1 || y < -1 || x + width > result.width + 1 || y + height > result.height + 1) return { reason: `The part reaches beyond the result, which is ${result.width} by ${result.height} pixels.` };
  const left = Math.max(0, x), top = Math.max(0, y);
  const area = { x: left, y: top, width: Math.min(result.width, x + width) - left, height: Math.min(result.height, y + height) - top };
  if (area.width < Math.min(MIN_AREA, result.width) || area.height < Math.min(MIN_AREA, result.height)) return { reason: `A part is at least ${MIN_AREA} pixels wide and high.` };
  return { area };
}

/** What is sent for a part: it and room around it, in the proportion of the shape nearest to that where the result allows it. */
export function windowOf(result: ImageSize, area: ImageArea): ImageArea {
  const room = Math.max(LEAST_ROOM, ROOM * Math.max(area.width, area.height));
  let width = Math.min(result.width, area.width + 2 * room), height = Math.min(result.height, area.height + 2 * room);
  const wanted = ratio(SHAPES[shapeOf({ width, height })]);
  if (width / height < wanted) width = Math.min(result.width, height * wanted); else height = Math.min(result.height, width / wanted);
  const within = (middle: number, side: number, whole: number) => Math.min(whole - side, Math.max(0, middle - side / 2));
  return { x: within(area.x + area.width / 2, width, result.width), y: within(area.y + area.height / 2, height, result.height), width, height };
}

/** The transform that shows one part of a result alone. */
export function cropped(transform: ImageTransform, area: ImageArea): ImageTransform {
  const { frame, angle } = transform;
  const centre = toPicture(frame, angle, area.x + area.width / 2 - frame.width / 2, area.y + area.height / 2 - frame.height / 2);
  return { turns: transform.turns, angle, frame: { cx: centre.x, cy: centre.y, width: area.width, height: area.height } };
}

/** A rectangle of one picture as it lies in the same picture at another size. */
export const scaled = (area: ImageArea, from: ImageSize, to: ImageSize): ImageArea => ({
  x: area.x * to.width / from.width, y: area.y * to.height / from.height, width: area.width * to.width / from.width, height: area.height * to.height / from.height,
});

/** Whether an answer has the shape of what was sent: only then is a place in one the same place in the other. */
export const sameShape = (one: ImageSize, other: ImageSize) => Math.abs(Math.log(ratio(one) / ratio(other))) < 0.03;

/** The largest size in a picture's own proportion that is no longer than a model's work may be. */
export function askedSize(size: ImageSize): ImageSize {
  const scale = Math.min(1, MAX_ASKED_SIDE / Math.max(size.width, size.height));
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}
