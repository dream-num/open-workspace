import type { Instant, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, addLocal, dateOf, icalendarDstPolicy, localMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { Todo } from "./todos";

/*
 * Where to-dos go in the calendar's grid, and what dragging them changes, worked out apart from drawing them so that
 * it can be tested without a browser (CAL-020 to CAL-022). A due date without a time is a mark in that day's all-day
 * row, on that date whatever the viewer's zone; a due time is a mark at its instant on the viewer's wall clock, with
 * no height; a planned block is a block from its start to its end. Moving a block never touches the due date, and
 * moving a due mark never touches the block.
 */

const DAY = 86_400_000;

function safeDecodeURIComponent(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** `#/tasks`, `#/tasks/item/<id>`, `#/calendar/tasks` and `#/calendar/tasks/item/<id>`: the Tasks view and a to-do opened in it, with optional anchor parameters. */
export function tasksPlace(route: string): { item?: string; list?: string; anchor?: boolean; passage?: string } | undefined {
  const [path, query = ""] = route.split("?", 2);
  const parts = path.split("/");
  const base = parts[1] === "tasks" ? 1 : parts[1] === "calendar" && parts[2] === "tasks" ? 2 : -1;
  if (base < 0) return undefined;
  const params = query ? new URLSearchParams(query) : undefined;
  const item = parts[base + 1] === "item" && parts[base + 2]
    ? safeDecodeURIComponent(parts[base + 2])
    : params?.get("task")?.trim() || undefined;
  const list = params?.get("list")?.trim() || undefined;
  const passage = params?.get("passage")?.trim() || undefined;
  const anchor = params?.get("anchor") === "1" || Boolean(list && item) || Boolean(passage);
  return {
    ...(item ? { item } : {}),
    ...(list ? { list } : {}),
    ...(anchor ? { anchor: true } : {}),
    ...(passage ? { passage } : {}),
  };
}

/** Extracts a compact, navigable selection anchor string from Univer Docs, Slides, or Sheets surface selections (Part T). */
export function extractSelectionAnchor(selection: unknown): string | undefined {
  if (!selection) return undefined;
  if (typeof selection === "string" && selection.trim()) return selection.trim().slice(0, 120);
  if (typeof selection === "object") {
    const rec = selection as Record<string, unknown>;
    if (typeof rec.start === "number" && typeof rec.end === "number" && Number.isFinite(rec.start) && Number.isFinite(rec.end) && rec.end > rec.start) {
      const seg = typeof rec.segment === "string" && rec.segment.trim() ? `${rec.segment.trim()}:` : "";
      return `doc:${seg}${Math.floor(rec.start)}-${Math.floor(rec.end)}`.slice(0, 120);
    }
    if (typeof rec.slide === "string" && rec.slide.trim()) {
      const el = typeof rec.element === "string" && rec.element.trim() ? `:${rec.element.trim()}` : "";
      return `slide:${rec.slide.trim()}${el}`.slice(0, 120);
    }
    if (typeof rec.range === "string" && rec.range.trim()) {
      const sheet = typeof rec.sheet === "string" && rec.sheet.trim() ? `${rec.sheet.trim()}!` : "";
      return `${sheet}${rec.range.trim()}`.slice(0, 120);
    }
    if (typeof rec.a1 === "string" && rec.a1.trim()) return rec.a1.trim().slice(0, 120);
    if (typeof rec.text === "string" && rec.text.trim()) return rec.text.trim().slice(0, 80);
    if (typeof rec.slideId === "string" && rec.slideId.trim()) return `slide:${rec.slideId.trim()}`;
  }
  return undefined;
}

export interface DueMarks {
  /** Due dates without a time: the column of the day among those shown. */
  dates: { todo: Todo; column: number }[];
  /** Due times: the day and the minutes from that day's midnight on the viewer's wall clock. */
  times: { todo: Todo; day: PlainDate; minutes: number }[];
}

/** The due marks of the days shown. */
export function dueMarks(todos: Todo[], days: PlainDate[], toLocal: (at: Instant) => LocalDateTime): DueMarks {
  const marks: DueMarks = { dates: [], times: [] };
  const index = new Map(days.map((day, at) => [day, at]));
  for (const todo of todos) {
    if (!todo.due) continue;
    if (!todo.due.at) {
      const column = index.get(todo.due.date);
      if (column !== undefined) marks.dates.push({ todo, column });
      continue;
    }
    const local = toLocal(todo.due.at);
    const day = dateOf(local);
    if (!index.has(day)) continue;
    marks.times.push({ todo, day, minutes: (localMilliseconds(local) - localMilliseconds(`${day}T00:00:00`)) / 60_000 });
  }
  return marks;
}

/** A planned block as the grid lays out timed things: its instants. */
export const placedBlock = (todo: Todo) => ({ id: `todo:${todo.id}`, start: todo.planned!.startAt, end: todo.planned!.endAt, time: { kind: "instant" as const, start: todo.planned!.startAt, end: todo.planned!.endAt }, todo });

/** A local time in a zone as an instant, the way the server reads a planned block (a skipped time shifted forward). */
const instantOf = (time: ITimeService, local: LocalDateTime, zone: TimeZoneId) => time.toInstant(local, zone, icalendarDstPolicy).instant!;
const pad = (value: number) => String(value).padStart(2, "0");
/** An instant on a zone's wall clock to the minute, as a form and the server take it. */
const minuteOf = (time: ITimeService, at: Instant, zone: TimeZoneId) => time.toLocal(at, zone).slice(0, 16);

/**
 * A planned block moved on the viewer's wall clock by days and minutes, or only its end moved (stretched), and given
 * back in the block's own zone: what `todos.item.schedule` takes.
 */
export function movedBlock(time: ITimeService, planned: NonNullable<Todo["planned"]>, viewerZone: TimeZoneId, change: { days?: number; minutes?: number; endMinutes?: number }) {
  const shift = (change.days ?? 0) * DAY + (change.minutes ?? 0) * 60_000;
  const viewerStart = addLocal(time.toLocal(planned.startAt, viewerZone), shift);
  const viewerEnd = addLocal(time.toLocal(planned.endAt, viewerZone), shift + (change.endMinutes ?? 0) * 60_000);
  // A block is at least a quarter of an hour.
  const end = localMilliseconds(viewerEnd) - localMilliseconds(viewerStart) < 15 * 60_000 ? addLocal(viewerStart, 15 * 60_000) : viewerEnd;
  return {
    start: minuteOf(time, instantOf(time, viewerStart, viewerZone), planned.timeZone),
    end: minuteOf(time, instantOf(time, end, viewerZone), planned.timeZone),
    timeZone: planned.timeZone,
  };
}

/** A due mark moved by days and, for a due time, minutes on the viewer's wall clock: what `todos.item.update` takes. */
export function movedDue(time: ITimeService, due: NonNullable<Todo["due"]>, viewerZone: TimeZoneId, change: { days?: number; minutes?: number }): { due: string; dueTimeZone?: TimeZoneId } {
  if (!due.at || !due.timeZone) return { due: addDays(due.date, change.days ?? 0) };
  const viewer = addLocal(time.toLocal(due.at, viewerZone), (change.days ?? 0) * DAY + (change.minutes ?? 0) * 60_000);
  return { due: minuteOf(time, instantOf(time, viewer, viewerZone), due.timeZone), dueTimeZone: due.timeZone };
}

/** Minutes snapped to the quarter hour, as Google Calendar's grid drags by. */
export const snapped = (minutes: number) => Math.round(minutes / 15) * 15;

/** A to-do's place among others when it is dropped between two of them: halfway, or one past an end. */
export function positionBetween(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 0;
  if (before === undefined) return after! - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}
