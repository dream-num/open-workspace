import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import { ArrowOutward, BlurOn, Crop, Pencil, Rectangle, Redo2, Type, Undo2 } from "../ui/icons";
import {
  ANNOTATOR_COLORS, ANNOTATOR_TOOLS, ANNOTATOR_WIDTHS, TEXT_SIZE_PER_WIDTH, commit, keptRect, rectOf, redo, startHistory, tooSmall, undo,
  type AnnotatorTool, type Point, type Rect, type Shape, type Size,
} from "./model.ts";
import { exportPng, paintAnnotation, paintShape } from "./render.ts";
import "./annotator.css";

/*
 * The annotator (CHAT-164): a picture, a crop and a few marks before it is sent. It opens over the page with the
 * picture fitted to the window; everything is kept in the picture's own pixels, so what is exported is as sharp as
 * what was captured. Escape cancels, Enter confirms, and Ctrl+Z and Ctrl+Shift+Z step back and forth.
 *
 * The finished picture is handed over as a promise inside the click that confirmed, so that whoever receives it can
 * still put it on the clipboard: browsers accept a clipboard write only during the click that asked for it.
 */

export interface ImageAnnotatorProps {
  image: HTMLCanvasElement | HTMLImageElement | ImageBitmap;
  /** The button that confirms; "Done" unless the caller says what happens next. */
  confirmLabel?: string;
  onDone(png: Promise<Blob>): void;
  onCancel(): void;
}

const ICONS = { crop: Crop, rectangle: Rectangle, arrow: ArrowOutward, pen: Pencil, text: Type, mosaic: BlurOn } as const;
const COLOR_NAMES = ["red", "yellow", "green", "blue", "black"] as const;

type Draft = { tool: Exclude<AnnotatorTool, "text">; from: Point; to: Point; points: Point[] };

export default function ImageAnnotator({ image, confirmLabel, onDone, onCancel }: ImageAnnotatorProps) {
  const t = useT();
  const titleId = useId();
  const picture = useMemo<Size>(() => ({ width: image.width, height: image.height }), [image]);
  const [tool, setTool] = useState<AnnotatorTool>("crop");
  const [color, setColor] = useState<string>(ANNOTATOR_COLORS[0]);
  const [thick, setThick] = useState(false);
  const [history, setHistory] = useState(startHistory);
  const [draft, setDraft] = useState<Draft>();
  const [writing, setWriting] = useState<{ at: Point; text: string; size: number }>();
  const dialog = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const committed = useRef<HTMLCanvasElement | null>(null);
  const present = history.present;

  /** How many of the picture's pixels one pixel of the screen covers, so that a line looks as wide as its button says. */
  const scale = () => {
    const shown = canvas.current?.getBoundingClientRect().width;
    return shown ? picture.width / shown : 1;
  };
  const lineWidth = () => Math.max(1, Math.round(ANNOTATOR_WIDTHS[thick ? 1 : 0] * scale()));

  const shapeOf = (from: Draft): Shape | undefined => {
    const width = lineWidth();
    if (from.tool === "rectangle") return { kind: "rectangle", rect: rectOf(from.from, from.to, picture), color, width };
    if (from.tool === "mosaic") return { kind: "mosaic", rect: rectOf(from.from, from.to, picture) };
    if (from.tool === "arrow") return { kind: "arrow", from: from.from, to: from.to, color, width };
    if (from.tool === "pen") return { kind: "pen", points: from.points, color, width };
    return undefined;
  };

  // What is settled is painted once into a canvas of its own; a drag then repaints only that and the shape in hand.
  useLayoutEffect(() => {
    const settled = committed.current ??= document.createElement("canvas");
    settled.width = picture.width;
    settled.height = picture.height;
    paintAnnotation(settled.getContext("2d", { willReadFrequently: true })!, image, picture, present);
  }, [image, picture, present]);

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d", { willReadFrequently: true });
    if (!context || !committed.current) return;
    context.clearRect(0, 0, picture.width, picture.height);
    context.drawImage(committed.current, 0, 0);
    const shape = draft && shapeOf(draft);
    if (shape) paintShape(context, shape, picture);
    const crop: Rect | undefined = draft?.tool === "crop" ? rectOf(draft.from, draft.to, picture) : present.crop;
    if (crop && !tooSmall(crop)) {
      // What the crop leaves out is dimmed here only: the exported picture is cut, not shaded.
      context.save();
      context.fillStyle = "rgba(0, 0, 0, 0.5)";
      context.beginPath();
      context.rect(0, 0, picture.width, picture.height);
      context.rect(crop.x, crop.y, crop.width, crop.height);
      context.fill("evenodd");
      context.strokeStyle = "#ffffff";
      context.lineWidth = Math.max(1, Math.round(scale()));
      context.strokeRect(crop.x, crop.y, crop.width, crop.height);
      context.restore();
    }
  });

  useEffect(() => { dialog.current?.querySelector<HTMLElement>("[data-tool][aria-pressed='true']")?.focus(); }, []);

  const pointOf = (event: ReactPointerEvent<HTMLCanvasElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - box.left) * picture.width / box.width, y: (event.clientY - box.top) * picture.height / box.height };
  };

  function writeDown() {
    if (!writing) return;
    setWriting(undefined);
    const text = writing.text.trim();
    if (text) setHistory((current) => commit(current, { ...current.present, shapes: [...current.present.shapes, { kind: "text", at: writing.at, text, color, size: writing.size }] }));
  }

  function down(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) return;
    if (writing) { writeDown(); return; }
    const at = pointOf(event);
    if (tool === "text") {
      event.preventDefault();
      setWriting({ at, text: "", size: Math.round(lineWidth() * TEXT_SIZE_PER_WIDTH) });
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraft({ tool, from: at, to: at, points: [at] });
  }

  function move(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!draft) return;
    const at = pointOf(event);
    setDraft({ ...draft, to: at, points: draft.tool === "pen" ? [...draft.points, at] : draft.points });
  }

  function up() {
    if (!draft) return;
    setDraft(undefined);
    const dragged = rectOf(draft.from, draft.to, picture);
    if (draft.tool === "crop") {
      // A click without a drag takes the crop away again.
      if (tooSmall(dragged)) { if (present.crop) setHistory(commit(history, { shapes: present.shapes })); } else setHistory(commit(history, { ...present, crop: dragged }));
      return;
    }
    const shape = shapeOf(draft);
    if (!shape) return;
    if ((shape.kind === "rectangle" || shape.kind === "mosaic") && tooSmall(dragged)) return;
    if (shape.kind === "arrow" && Math.hypot(draft.to.x - draft.from.x, draft.to.y - draft.from.y) < lineWidth() * 2) return;
    setHistory(commit(history, { ...present, shapes: [...present.shapes, shape] }));
  }

  function done() {
    const text = writing?.text.trim();
    const final = text && writing ? { ...present, shapes: [...present.shapes, { kind: "text" as const, at: writing.at, text, color, size: writing.size }] } : present;
    onDone(exportPng(image, picture, final));
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const typing = target.tagName === "TEXTAREA";
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (writing) setWriting(undefined); else onCancel();
    } else if (event.key === "Enter" && !typing && target.tagName !== "BUTTON") {
      event.preventDefault();
      done();
    } else if ((event.ctrlKey || event.metaKey) && !typing && (event.key === "z" || event.key === "Z" || event.key === "y")) {
      event.preventDefault();
      setHistory(event.shiftKey || event.key === "y" ? redo : undo);
    } else if (event.key === "Tab") {
      // The page behind is not part of this: the focus goes round inside the dialog.
      const stops = [...dialog.current?.querySelectorAll<HTMLElement>("button:not([disabled]), textarea, canvas[tabindex]") ?? []];
      const first = stops[0], last = stops.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }

  const kept = keptRect(present, picture);
  const shownScale = scale();
  return createPortal(<div ref={dialog} className="ow-annot" role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="image-annotator" onKeyDown={keyDown}>
    <header className="ow-annot-bar">
      <h2 id={titleId}>{t("workspace.annotator.title")}</h2>
      <div className="ow-annot-group" role="toolbar" aria-label={t("workspace.annotator.tools")}>
        {ANNOTATOR_TOOLS.map((id) => {
          const Icon = ICONS[id];
          const name = t(`workspace.annotator.tool.${id}`);
          return <button key={id} type="button" data-tool={id} aria-pressed={tool === id} aria-label={name} title={name}
            onClick={() => { writeDown(); setTool(id); }}><Icon size={20}/></button>;
        })}
      </div>
      <div className="ow-annot-group" role="group" aria-label={t("workspace.annotator.color")}>
        {ANNOTATOR_COLORS.map((value, index) => {
          const name = t(`workspace.annotator.color.${COLOR_NAMES[index]!}`);
          return <button key={value} type="button" className="ow-annot-swatch" data-color={value} aria-pressed={color === value} aria-label={name} title={name}
            onClick={() => setColor(value)}><span style={{ background: value }}/></button>;
        })}
      </div>
      <div className="ow-annot-group" role="group" aria-label={t("workspace.annotator.width")}>
        {[false, true].map((value) => {
          const name = t(value ? "workspace.annotator.thick" : "workspace.annotator.thin");
          return <button key={String(value)} type="button" className="ow-annot-width" aria-pressed={thick === value} aria-label={name} title={name}
            onClick={() => setThick(value)}><span style={{ height: ANNOTATOR_WIDTHS[value ? 1 : 0] }}/></button>;
        })}
      </div>
      <div className="ow-annot-group">
        <button type="button" disabled={!history.past.length} aria-label={t("workspace.annotator.undo")} title={t("workspace.annotator.undo")} onClick={() => setHistory(undo)}><Undo2 size={20}/></button>
        <button type="button" disabled={!history.future.length} aria-label={t("workspace.annotator.redo")} title={t("workspace.annotator.redo")} onClick={() => setHistory(redo)}><Redo2 size={20}/></button>
      </div>
      <span className="ow-annot-grow"/>
      <button type="button" className="ow-annot-cancel" onClick={onCancel}>{t("workspace.annotator.cancel")}</button>
      <button type="button" className="ow-annot-done" data-testid="image-annotator-done" onClick={done}>{confirmLabel ?? t("workspace.annotator.done")}</button>
    </header>
    <p className="ow-annot-hint" role="status">{t(`workspace.annotator.hint.${tool}`)} <span data-testid="image-annotator-size">{kept.width} × {kept.height}</span></p>
    <div className="ow-annot-stage">
      <div className="ow-annot-holder" data-tool={tool}>
        <canvas ref={canvas} width={picture.width} height={picture.height} role="img" aria-label={t("workspace.annotator.picture")}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDraft(undefined)}/>
        {writing && <textarea autoFocus className="ow-annot-text" aria-label={t("workspace.annotator.tool.text")} placeholder={t("workspace.annotator.textPlaceholder")}
          rows={Math.max(1, writing.text.split("\n").length)} value={writing.text}
          style={{ left: `${writing.at.x / picture.width * 100}%`, top: `${writing.at.y / picture.height * 100}%`, color, fontSize: writing.size / shownScale, lineHeight: 1.25 }}
          onChange={(event) => setWriting({ ...writing, text: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); writeDown(); } }}
          onBlur={writeDown}/>}
      </div>
    </div>
  </div>, document.body);
}
