import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { timeText } from "./format";
import { snapped } from "./tasks-layout";
import type { Todo } from "./todos";

/*
 * To-dos drawn in the grid (CAL-020 to CAL-022, CAL-030): a planned block, as Google Calendar draws a task (a chip on
 * #4285f4, radius 6px, with a 14px white ring at its start that finishes it, then the title in 14px white;
 * docs/ui/calendar.md, "Task in the week"), and a Due mark, which takes no time: in the all-day row for a date, and at
 * its time as a line with a label for a due time. A block is dragged to another day and hour or stretched from its
 * bottom edge; a mark is dragged to another day or time. Both move from the keyboard too (CAL-052): the arrows by a
 * quarter of an hour or a day, Shift with up and down stretching a block. Dragging one never moves the other.
 */

export interface GridMove { days?: number; minutes?: number; endMinutes?: number }

/** A pointer drag on the grid: how far it went in days and quarter hours, and whether it went anywhere. */
function useDrag(hour: number, columnWidth: () => number, onDone: (move: GridMove) => void, onTap: () => void) {
  const start = useRef<{ x: number; y: number; stretch: boolean; open: boolean }>(undefined);
  /** Set by a drag, so that the click its release makes does not also open the to-do. */
  const dragged = useRef(false);
  /** Set when a press that did not move opened the to-do, so that a click reaching the button does not open it twice. */
  const tapped = useRef(false);
  const [offset, setOffset] = useState<{ x: number; y: number; stretch: boolean }>();
  const moveOf = (x: number, y: number, stretch: boolean, timed: boolean): GridMove => {
    const days = Math.round(x / Math.max(1, columnWidth()));
    const minutes = timed ? snapped((y / hour) * 60) : 0;
    return stretch ? { endMinutes: timed ? minutes : days * 1440 } : { days, minutes };
  };
  return {
    offset,
    /** Whether the click now coming ends a drag: answered once. */
    wasDrag: () => { const was = dragged.current || tapped.current; dragged.current = false; tapped.current = false; return was; },
    handlers: (timed: boolean) => ({
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        const stretch = (event.target as HTMLElement).dataset.stretch === "true";
        if ((event.target as HTMLElement).dataset.ring === "true") return;
        // The pointer is captured at the press so a drag goes on outside the mark; the click a capture leaves goes to
        // the mark rather than its button, so a press on the button that does not move opens the to-do from here.
        const open = Boolean((event.target as HTMLElement).closest?.(".cal-task-open, .cal-due-label"));
        start.current = { x: event.clientX, y: event.clientY, stretch, open };
        dragged.current = false;
        tapped.current = false;
        event.currentTarget.setPointerCapture?.(event.pointerId);
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        if (!start.current) return;
        const x = event.clientX - start.current.x, y = event.clientY - start.current.y;
        if (Math.abs(x) + Math.abs(y) > 4) setOffset({ x, y, stretch: start.current.stretch });
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => {
        const from = start.current;
        start.current = undefined;
        setOffset(undefined);
        if (!from) return;
        const x = event.clientX - from.x, y = event.clientY - from.y;
        if (Math.abs(x) + Math.abs(y) <= 4) {
          if (from.open) { tapped.current = true; onTap(); }
          return;
        }
        dragged.current = true;
        const move = moveOf(x, y, from.stretch, timed);
        if (move.days || move.minutes || move.endMinutes) onDone(move);
      },
      onPointerCancel: () => { start.current = undefined; setOffset(undefined); },
    }),
    preview: (timed: boolean): CSSProperties | undefined => {
      if (!offset) return undefined;
      const move = moveOf(offset.x, offset.y, offset.stretch, timed);
      if (offset.stretch && !timed) return { marginRight: 8 - (move.endMinutes ?? 0) / 1440 * columnWidth(), zIndex: 5 };
      return offset.stretch ? { marginBottom: -(move.endMinutes ?? 0) * hour / 60 } : { translate: `${(move.days ?? 0) * columnWidth()}px ${(move.minutes ?? 0) * hour / 60}px`, zIndex: 5 };
    },
  };
}

/** The keys that move a block or a mark: arrows by a quarter of an hour or a day; Shift with up and down stretches a block. */
function keyMove(key: KeyboardEvent, timed: boolean, stretchable: boolean): GridMove | undefined {
  const by = { ArrowUp: -15, ArrowDown: 15 } as Record<string, number>;
  if (key.key in by && timed) return key.shiftKey && stretchable ? { endMinutes: by[key.key] } : { minutes: by[key.key] };
  if (!timed && stretchable && key.shiftKey) {
    if (key.key === "ArrowLeft") return { endMinutes: -1440 };
    if (key.key === "ArrowRight") return { endMinutes: 1440 };
  }
  if (key.key === "ArrowLeft") return { days: -1 };
  if (key.key === "ArrowRight") return { days: 1 };
  return undefined;
}

export function TodoBlock({ todo, span = false, style, hour, zone, columnWidth, short, onOpen, onComplete, onMove }: {
  todo: Todo; span?: boolean; style: CSSProperties; hour: number; zone: TimeZoneId; columnWidth: () => number; short: boolean;
  onOpen: () => void; onComplete: () => void; onMove: (move: GridMove) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const movable = todo.access !== "read";
  const drag = useDrag(hour, columnWidth, onMove, onOpen);
  const start = timeText(todo.planned!.startAt, zone, locale), end = timeText(todo.planned!.endAt, zone, locale);
  const done = todo.state === "done";
  return <div className={`cal-task-block ${span ? "cal-task-span" : ""} ${short ? "short" : ""} ${done ? "done" : ""} ${todo.planned!.afterDue ? "late" : ""}`}
    style={{ ...style, ...drag.preview(!span) }} {...(movable ? drag.handlers(!span) : {})}>
    <button type="button" data-ring="true" className={`cal-block-ring ${done ? "done" : ""}`} disabled={!movable}
      aria-label={t(done ? "calendar.tasks.markUncompletedNamed" : "calendar.tasks.markCompletedNamed", { title: todo.title })}
      onPointerDown={(event) => event.stopPropagation()} onClick={onComplete}/>
    <button type="button" className="cal-task-open" onClick={() => { if (!drag.wasDrag()) onOpen(); }}
      aria-label={t(done ? "calendar.tasks.blockDone" : "calendar.tasks.block", { title: todo.title, start, end }) + (todo.planned!.afterDue ? `, ${t("calendar.tasks.afterDue")}` : "")}
      aria-keyshortcuts={movable ? span ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight" : "ArrowUp ArrowDown ArrowLeft ArrowRight Shift+ArrowUp Shift+ArrowDown" : undefined}
      onKeyDown={(key) => { const move = movable && keyMove(key, !span, true); if (move) { key.preventDefault(); onMove(move); } }}>
      <span className="cal-task-title">{todo.title}</span>
      {!short && <span className="cal-event-time">{start} – {end}</span>}
    </button>
    {movable && <span className="cal-stretch" data-stretch="true" aria-hidden/>}
  </div>;
}

/** A Due mark: a chip in the all-day row (`timed` false), or a line at its time with the chip at its start. */
export function DueMark({ todo, timed, style, hour, zone, columnWidth, onOpen, onMove }: {
  todo: Todo; timed: boolean; style: CSSProperties; hour: number; zone: TimeZoneId; columnWidth: () => number; onOpen: () => void; onMove: (move: GridMove) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const movable = todo.access !== "read";
  const drag = useDrag(hour, columnWidth, onMove, onOpen);
  const done = todo.state === "done";
  const when = timed && todo.due?.at ? timeText(todo.due.at, zone, locale) : t("calendar.allDay");
  return <div className={`${timed ? "cal-due-line" : "cal-due"} ${done ? "done" : ""} ${todo.overdue ? "overdue" : ""}`}
    style={{ ...style, ...drag.preview(timed) }} {...(movable ? drag.handlers(timed) : {})}>
    <button type="button" className="cal-due-label" onClick={() => { if (!drag.wasDrag()) onOpen(); }}
      aria-label={t(done ? "calendar.tasks.dueMarkDone" : "calendar.tasks.dueMark", { title: todo.title, when })}
      aria-keyshortcuts={movable ? (timed ? "ArrowUp ArrowDown ArrowLeft ArrowRight" : "ArrowLeft ArrowRight") : undefined}
      onKeyDown={(key) => { const move = movable && keyMove(key, timed, false); if (move) { key.preventDefault(); onMove(move); } }}>
      <span className="cal-due-word">{t("calendar.tasks.dueWord")}</span>{todo.title}
    </button>
  </div>;
}
