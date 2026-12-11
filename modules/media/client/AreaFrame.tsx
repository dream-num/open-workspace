import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { MIN_AREA } from "@open-workspace/media-contracts/asks";
import type { ImageArea } from "@open-workspace/media-contracts/draw";
import type { ImageSize } from "@open-workspace/media-contracts/image";
import type { ImageStore } from "./store";

/*
 * The part of the picture a model is to change, over the picture as it is shown: drawn with the mouse on it, or put in
 * its middle by the bar's button, which is the way for a finger and the keyboard. It is then moved and sized like the
 * frame of "Crop and rotate". Places are in pixels of the result, whatever size it is shown at.
 */

type Corner = "nw" | "ne" | "se" | "sw";
const CORNERS: readonly (readonly [Corner, string])[] = [
  ["nw", "images.area.corner.nw"], ["ne", "images.area.corner.ne"], ["se", "images.area.corner.se"], ["sw", "images.area.corner.sw"],
];
const ARROWS: Record<string, readonly [number, number] | undefined> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

const held = (value: number, least: number, most: number) => Math.max(least, Math.min(most, value));
/** The least side of a part in a result, whose own may be shorter still. */
const least = ({ width, height }: ImageSize) => ({ width: Math.min(MIN_AREA, width), height: Math.min(MIN_AREA, height) });

/** The middle of a result, half as wide and high. */
export function middle(result: ImageSize): ImageArea {
  const { width, height } = least(result), across = Math.max(width, result.width / 2), down = Math.max(height, result.height / 2);
  return { x: (result.width - across) / 2, y: (result.height - down) / 2, width: across, height: down };
}

/** A part moved by (`dx`, `dy`), whole or by one corner, within the result. */
function moved(area: ImageArea, grip: Corner | "move", dx: number, dy: number, result: ImageSize): ImageArea {
  if (grip === "move") return { ...area, x: held(area.x + dx, 0, result.width - area.width), y: held(area.y + dy, 0, result.height - area.height) };
  const { width, height } = least(result);
  let left = area.x, top = area.y, right = left + area.width, bottom = top + area.height;
  if (grip.endsWith("w")) left = held(left + dx, 0, right - width); else right = held(right + dx, left + width, result.width);
  if (grip.startsWith("n")) top = held(top + dy, 0, bottom - height); else bottom = held(bottom + dy, top + height, result.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Follows a pointer until it lets go. `scale` is result pixels to one CSS pixel. */
function follow(event: ReactPointerEvent<HTMLElement>, scale: number, move: (dx: number, dy: number) => void, end?: (moved: boolean) => void) {
  event.preventDefault();
  const target = event.currentTarget, from = { x: event.clientX, y: event.clientY };
  let far = false;
  target.setPointerCapture(event.pointerId);
  const on = (now: PointerEvent) => {
    far ||= Math.hypot(now.clientX - from.x, now.clientY - from.y) > 4;
    if (far) move((now.clientX - from.x) * scale, (now.clientY - from.y) * scale);
  };
  const off = () => {
    target.removeEventListener("pointermove", on);
    target.removeEventListener("pointerup", off);
    target.removeEventListener("pointercancel", off);
    end?.(far);
  };
  target.addEventListener("pointermove", on);
  target.addEventListener("pointerup", off);
  target.addEventListener("pointercancel", off);
}

/**
 * Starts a part where the mouse goes down on the picture; a click alone lets go of the one there is. A finger draws one
 * only where there is one already, so that it can otherwise move the page.
 */
export function drawArea(store: ImageStore, result: ImageSize, event: ReactPointerEvent<HTMLElement>) {
  if (event.button !== 0 || store.locked || !store.offers.has("prompt") || (event.pointerType !== "mouse" && !store.area)) return;
  const box = event.currentTarget.getBoundingClientRect(), scale = result.width / box.width;
  const x = held((event.clientX - box.left) * scale, 0, result.width), y = held((event.clientY - box.top) * scale, 0, result.height), { width, height } = least(result);
  follow(event, scale, (dx, dy) => {
    const left = held(Math.min(x, x + dx), 0, result.width - width), top = held(Math.min(y, y + dy), 0, result.height - height);
    const right = held(Math.max(x, x + dx), left + width, result.width), bottom = held(Math.max(y, y + dy), top + height, result.height);
    store.setArea({ x: left, y: top, width: right - left, height: bottom - top });
  }, (far) => { if (!far) store.setArea(undefined); });
}

export function AreaFrame({ store, result }: { store: ImageStore; result: ImageSize }) {
  const t = useT(), { area } = store;
  if (!area) return null;
  const share = (value: number, whole: number) => `${value / whole * 100}%`;
  const place = { left: share(area.x, result.width), top: share(area.y, result.height), width: share(area.width, result.width), height: share(area.height, result.height) };
  const drag = (grip: Corner | "move") => (event: ReactPointerEvent<HTMLElement>) => {
    const sheet = event.currentTarget.closest<HTMLElement>(".mi-sheet");
    if (event.button !== 0 || !sheet) return;
    follow(event, result.width / sheet.clientWidth, (dx, dy) => store.setArea(moved(area, grip, dx, dy, result)));
  };
  const nudge = (grip: Corner | "move") => (event: ReactKeyboardEvent<HTMLElement>) => {
    const by = ARROWS[event.key], step = Math.max(result.width, result.height) / (event.shiftKey ? 20 : 200);
    if (event.key === "Escape") store.setArea(undefined);
    if (!by) return;
    event.preventDefault();
    store.setArea(moved(area, grip, by[0] * step, by[1] * step, result));
  };
  return <>
    <div className="mi-dim" aria-hidden="true"><div style={place}/></div>
    <div className="mi-area" style={place} tabIndex={0} role="group" aria-label={t("images.area.frame")} data-testid="image-area" onPointerDown={drag("move")} onKeyDown={nudge("move")}>
      {CORNERS.map(([corner, label]) => <button key={corner} type="button" className={`mi-corner mi-${corner}`} aria-label={t(label)} data-testid={`image-area-${corner}`}
        style={{ left: corner.endsWith("e") ? "100%" : 0, top: corner.startsWith("s") ? "100%" : 0 }}
        onPointerDown={(event) => { event.stopPropagation(); drag(corner)(event); }} onKeyDown={(event) => { event.stopPropagation(); nudge(corner)(event); }}/>)}
    </div>
  </>;
}
