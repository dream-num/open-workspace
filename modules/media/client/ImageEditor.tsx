import {
  useLayoutEffect, useRef, useState, useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { EllipsisVertical, Lock, LockOpen, Rotate90Ccw } from "@open-workspace/client-core/ui/icons";
import {
  ANGLE_LIMIT, largest, limit, MIN_FRAME, outputSize, shrunk, toPicture, turnedSize,
  type ImageFrame, type ImageSize, type ImageTransform,
} from "@open-workspace/media-contracts/image";
import { drawPicture, drawResult } from "@open-workspace/media-contracts/draw";
import { AreaFrame, drawArea } from "./AreaFrame";
import { ChangeBar } from "./ChangeBar";
import type { ImageStore } from "./store";
import "./media.css";

/*
 * What the image editor draws inside the editor shell: the result, and the mode in which its frame is set. The
 * mode follows Google Pics' "Transform" (docs/ui/media.md): proportions above the picture, a frame with a handle at
 * each corner over it, a rotation ruler with a quarter turn beside it, Reset and Done below.
 */

/** The proportions offered first, as Google Pics offers them, and the ones behind "More aspect ratios". */
const RATIOS: readonly (readonly [string, number])[] = [["16:9", 16 / 9], ["4:3", 4 / 3], ["3:2", 3 / 2], ["5:4", 5 / 4], ["1:1", 1]];
const MORE: readonly (readonly [string, number])[] = [["4:5", 4 / 5], ["2:3", 2 / 3], ["3:4", 3 / 4], ["9:16", 9 / 16]];
const TICKS = [-90, -60, -30, 0, 30, 60, 90];
/** Room around the picture, in CSS pixels. */
const PADDING = 32;

type Corner = "nw" | "ne" | "se" | "sw";
type Grip = Corner | "move";
const CORNERS: readonly (readonly [Corner, string])[] = [
  ["nw", "images.transform.corner.nw"], ["ne", "images.transform.corner.ne"], ["se", "images.transform.corner.se"], ["sw", "images.transform.corner.sw"],
];
const ARROWS: Record<string, readonly [number, number] | undefined> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

const radians = (degrees: number) => degrees * Math.PI / 180;
const close = (one: number | undefined, other: number) => one !== undefined && Math.abs(one - other) < 1e-6;
const area = (frame: ImageFrame) => frame.width * frame.height;
const signed = (angle: number) => `${angle > 0 ? "+" : ""}${Math.round(angle)}°`;

/** Where the frame sits on the stage while it is set: the turned picture is shown whole, the frame over it. */
function frameOnStage(box: ImageSize, size: ImageSize, transform: ImageTransform) {
  const turn = radians(transform.angle), cos = Math.cos(turn), sin = Math.sin(turn);
  const scale = Math.max(1e-4, Math.min(
    (box.width - 2 * PADDING) / (size.width * Math.abs(cos) + size.height * Math.abs(sin)),
    (box.height - 2 * PADDING) / (size.width * Math.abs(sin) + size.height * Math.abs(cos)),
  ));
  const { frame } = transform, x = frame.cx - size.width / 2, y = frame.cy - size.height / 2;
  const width = frame.width * scale, height = frame.height * scale;
  return { scale, width, height, left: box.width / 2 + (x * cos - y * sin) * scale - width / 2, top: box.height / 2 + (x * sin + y * cos) * scale - height / 2 };
}

/** The frame a grip asks for after moving by (`dx`, `dy`) source pixels along the result's sides. It may not fit yet. */
function asked(start: ImageTransform, size: ImageSize, grip: Grip, dx: number, dy: number, ratio: number | undefined): ImageFrame {
  const turn = radians(start.angle), cos = Math.cos(turn), sin = Math.sin(turn);
  const x = start.frame.cx - size.width / 2, y = start.frame.cy - size.height / 2;
  // The frame's sides, measured from the picture's centre along the result's own sides.
  const cx = x * cos - y * sin, cy = x * sin + y * cos;
  let left = cx - start.frame.width / 2, right = cx + start.frame.width / 2, top = cy - start.frame.height / 2, bottom = cy + start.frame.height / 2;
  if (grip === "move") {
    left += dx; right += dx; top += dy; bottom += dy;
  } else {
    const west = grip.endsWith("w"), north = grip.startsWith("n");
    if (west) left = Math.min(left + dx, right - MIN_FRAME); else right = Math.max(right + dx, left + MIN_FRAME);
    if (north) top = Math.min(top + dy, bottom - MIN_FRAME); else bottom = Math.max(bottom + dy, top + MIN_FRAME);
    if (ratio) {
      // A locked proportion keeps the corner opposite the grip where it is.
      let width = right - left, height = bottom - top;
      if (width / height > ratio) width = height * ratio; else height = width / ratio;
      if (west) left = right - width; else right = left + width;
      if (north) top = bottom - height; else bottom = top + height;
    }
  }
  const centre = toPicture({ cx: size.width / 2, cy: size.height / 2, width: 0, height: 0 }, start.angle, (left + right) / 2, (top + bottom) / 2);
  return { cx: centre.x, cy: centre.y, width: right - left, height: bottom - top };
}

export function ImageEditor({ store, name, initialRatio, done }: { store: ImageStore; name: string; initialRatio?: number; done?: () => void }) {
  const t = useT();
  useSyncExternalStore(store.subscribe, store.version);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState<ImageSize>({ width: 0, height: 0 });
  /** The proportion the frame is held to, when it is. It belongs to this visit and is not kept with the file. */
  const [ratio, setRatio] = useState<number | undefined>(initialRatio);
  const [more, setMore] = useState(false);
  /** The transform a turn of the ruler started from, until the hand lets go. */
  const turning = useRef<ImageTransform | null>(null);
  const { document: file, picture, mode } = store;
  const transform = file?.transform;
  const size = file && transform ? turnedSize(file.source, transform.turns) : undefined;
  const placed = mode === "transform" && size && transform && box.width > 0 ? frameOnStage(box, size, transform) : undefined;

  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => setBox({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [Boolean(file)]);

  useLayoutEffect(() => {
    const target = canvas.current, context = target?.getContext("2d");
    if (!target || !context || !file || !picture || !transform || !size || !box.width || !box.height) return;
    const density = window.devicePixelRatio || 1;
    const fill = (width: number, height: number) => {
      target.width = Math.max(1, Math.round(width * density));
      target.height = Math.max(1, Math.round(height * density));
      target.style.width = `${width}px`;
      target.style.height = `${height}px`;
    };
    if (!placed) {
      const out = outputSize(transform);
      const fit = Math.min(1, (box.width - 2 * PADDING) / out.width, (box.height - 2 * PADDING) / out.height);
      const scale = Math.max(0.01, fit * store.zoom);
      fill(Math.max(1, Math.round(out.width * scale)), Math.max(1, Math.round(out.height * scale)));
      // Sizing a canvas clears its settings, so the quality is asked for after it.
      context.imageSmoothingQuality = "high";
      drawResult(context, picture, file.source, transform, target.width / transform.frame.width);
      return;
    }
    fill(box.width, box.height);
    context.imageSmoothingQuality = "high";
    context.setTransform(density, 0, 0, density, 0, 0);
    context.clearRect(0, 0, box.width, box.height);
    context.save();
    context.translate(box.width / 2, box.height / 2);
    context.rotate(radians(transform.angle));
    context.scale(placed.scale, placed.scale);
    context.translate(-size.width / 2, -size.height / 2);
    drawPicture(context, picture, file.source, transform.turns);
    context.restore();
    // What the frame leaves out is darkened, and the frame is divided in thirds, in the picture's own pixels:
    // a canvas cannot read the interface's tokens, and white on black holds on every picture.
    const { left, top, width, height } = placed;
    context.beginPath();
    context.rect(0, 0, box.width, box.height);
    context.rect(left, top, width, height);
    context.fillStyle = "rgba(0, 0, 0, 0.6)";
    context.fill("evenodd");
    context.lineWidth = 1;
    context.strokeStyle = "rgba(255, 255, 255, 0.45)";
    context.beginPath();
    for (const third of [1 / 3, 2 / 3]) {
      context.moveTo(Math.round(left + width * third) + 0.5, top);
      context.lineTo(Math.round(left + width * third) + 0.5, top + height);
      context.moveTo(left, Math.round(top + height * third) + 0.5);
      context.lineTo(left + width, Math.round(top + height * third) + 0.5);
    }
    context.stroke();
    context.strokeStyle = "rgba(255, 255, 255, 0.9)";
    context.strokeRect(left + 0.5, top + 0.5, width - 1, height - 1);
  });

  if (!file || !picture || !transform || !size) return <div className="mi mi-empty"><p role="alert">{t("images.unreadable")}</p></div>;

  const held = (frame: ImageFrame, start: ImageTransform) => limit(size, start.frame, frame, start.angle);
  const drag = (grip: Grip) => (event: ReactPointerEvent<HTMLElement>) => {
    if (!placed || event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget, start = transform, from = { x: event.clientX, y: event.clientY }, scale = placed.scale;
    target.setPointerCapture(event.pointerId);
    const move = (now: PointerEvent) =>
      store.show({ ...start, frame: held(asked(start, size, grip, (now.clientX - from.x) / scale, (now.clientY - from.y) / scale, ratio), start) });
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      store.commit(start);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };
  const nudge = (grip: Grip) => (event: ReactKeyboardEvent<HTMLElement>) => {
    const by = ARROWS[event.key];
    if (!by || !placed) return;
    event.preventDefault();
    const step = (event.shiftKey ? 10 : 1) / placed.scale;
    store.apply({ ...transform, frame: held(asked(transform, size, grip, by[0] * step, by[1] * step, ratio), transform) });
  };
  const choose = (value: number) => {
    setRatio(value);
    // Around where the frame is, or around the middle of the picture when that keeps more of it.
    const here = largest(size, transform.angle, value, transform.frame), middle = largest(size, transform.angle, value);
    store.apply({ ...transform, frame: area(here) >= area(middle) ? here : middle });
  };
  const rotate = (angle: number) => {
    const start = turning.current ?? transform;
    turning.current = start;
    store.show({ ...start, angle, frame: shrunk(size, start.frame, angle) });
  };
  const settle = () => {
    if (turning.current) store.commit(turning.current);
    turning.current = null;
  };
  const chip = ([label, value]: readonly [string, number]) =>
    <button key={label} type="button" className="mi-chip" aria-pressed={close(ratio, value)} onClick={() => choose(value)}>{label}</button>;

  return <div className={`mi mi-${mode}`} data-testid="image-editor">
    {mode === "transform" && <header className="mi-head">
      <h2>{t("images.transform.title")}</h2>
      <p>{t("images.transform.subtitle")}</p>
      <div className="mi-ratios" role="group" aria-label={t("images.transform.ratios")}>
        {initialRatio === 4 && chip(["4:1", 4])}
        {RATIOS.map(chip)}
        <button type="button" className="mi-round" aria-expanded={more} aria-label={t("images.transform.moreRatios")} title={t("images.transform.moreRatios")}
          onClick={() => setMore(!more)}><EllipsisVertical size={20}/></button>
        <button type="button" className="mi-round" aria-pressed={ratio !== undefined} aria-label={t("images.transform.lock")} title={t("images.transform.lock")}
          data-testid="image-ratio-lock" onClick={() => setRatio(ratio === undefined ? transform.frame.width / transform.frame.height : undefined)}>
          {ratio === undefined ? <LockOpen size={20}/> : <Lock size={20}/>}</button>
      </div>
      {more && <div className="mi-ratios" role="group" aria-label={t("images.transform.moreRatios")}>
        <button type="button" className="mi-chip" aria-pressed={ratio === undefined} onClick={() => setRatio(undefined)}>{t("images.transform.free")}</button>
        <button type="button" className="mi-chip" aria-pressed={close(ratio, size.width / size.height)} onClick={() => choose(size.width / size.height)}>{t("images.transform.original")}</button>
        {MORE.map(chip)}
      </div>}
    </header>}
    <div className="mi-stage" ref={stage}>
      <div className="mi-sheet" data-area={store.area ? "" : undefined}>
        <canvas ref={canvas} role="img" aria-label={t("images.picture", { name })} data-testid="image-canvas"
          data-width={outputSize(transform).width} data-height={outputSize(transform).height}
          onPointerDown={mode === "view" ? (event) => drawArea(store, transform.frame, event) : undefined}/>
        {mode === "view" && <AreaFrame store={store} result={transform.frame}/>}
      </div>
      {placed && <>
        <div className="mi-frame" style={{ left: placed.left, top: placed.top, width: placed.width, height: placed.height }} tabIndex={0} role="group"
          aria-label={t("images.transform.frame")} data-testid="image-frame" onPointerDown={drag("move")} onKeyDown={nudge("move")}/>
        {CORNERS.map(([corner, label]) => <button key={corner} type="button" className={`mi-corner mi-${corner}`} aria-label={t(label)} data-testid={`image-corner-${corner}`}
          style={{ left: placed.left + (corner.endsWith("e") ? placed.width : 0), top: placed.top + (corner.startsWith("s") ? placed.height : 0) }}
          onPointerDown={drag(corner)} onKeyDown={nudge(corner)}/>)}
      </>}
    </div>
    {mode === "transform" && <footer className="mi-foot">
      <div className="mi-turning">
        <button type="button" className="mi-round mi-outlined" aria-label={t("images.transform.turn")} title={t("images.transform.turn")} data-testid="image-turn"
          onClick={() => { store.turn(); setRatio(ratio && 1 / ratio); }}><Rotate90Ccw size={20}/></button>
        <div className="mi-ruler">
          <output aria-hidden="true">{signed(transform.angle)}</output>
          <input type="range" min={-ANGLE_LIMIT} max={ANGLE_LIMIT} step={1} value={Math.round(transform.angle)} aria-label={t("images.transform.angle")}
            aria-valuetext={signed(transform.angle)} data-testid="image-angle" onChange={(event) => rotate(Number(event.currentTarget.value))}
            onPointerUp={settle} onKeyUp={settle} onBlur={settle}/>
          <div className="mi-ticks" aria-hidden="true">{TICKS.map((tick) => <span key={tick}>{signed(tick)}</span>)}</div>
        </div>
        <button type="button" className="mi-pill mi-outlined" disabled={store.untouched} data-testid="image-reset" onClick={() => { setRatio(undefined); store.reset(); }}>
          {t("images.transform.reset")}</button>
      </div>
      <button type="button" className="mi-pill mi-done" data-testid="image-done" onClick={done ?? (() => store.setMode("view"))}>{t("images.transform.done")}</button>
    </footer>}
    {mode === "view" && <ChangeBar store={store}/>}
  </div>;
}
