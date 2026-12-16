import type { Instant, LocalDateTime, PlainDate, TimeZoneId, WeekDay } from "@open-workspace/core/localization";
import { formatRecurrence, parseRecurrence, type EventTime } from "@open-workspace/intl/recurrence";
import { addDays, dateOf, daysInMonth, epochMilliseconds, instant, isPlainDate, localMilliseconds, parsePlainDate, plainDate, weekDayOf, type ITimeService } from "@open-workspace/intl/time";

/*
 * Where things go in the grid, worked out apart from drawing them so that it can be tested without a browser. Days are
 * dates on the viewer's wall clock; an occurrence is placed by its instants as that wall clock shows them, except an
 * all-day one, which is placed by its own dates and never moved through midnight (GLB-029).
 */

export type View = "day" | "week" | "month" | "year" | "schedule" | "fourDays";
export interface Place { view: View; date: PlainDate }

export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const views: View[] = ["day", "week", "month", "year", "schedule", "fourDays"];
/** `#/calendar/<view>/<date>`; anything else is the week of today. */
export function placeOf(route: string, today: PlainDate): Place {
  const [, , view, date] = route.split("?")[0].split("/");
  return { view: views.includes(view as View) ? view as View : "week", date: date && isPlainDate(date) ? date : today };
}
export const routeOf = (place: Place) => `#/calendar/${place.view}/${place.date}`;

/** The first day of the week a date is in. Days of the week are 1 (Monday) to 7 (Sunday). */
export const weekStart = (date: PlainDate, firstDay: WeekDay): PlainDate => addDays(date, -((weekDayOf(date) - firstDay + 7) % 7));
const firstOfMonth = (date: PlainDate) => plainDate({ ...parsePlainDate(date), day: 1 });

/** The weeks a month view shows: every week that has a day of the month, five or six of them. */
export function monthDays(date: PlainDate, firstDay: WeekDay): PlainDate[] {
  const first = firstOfMonth(date);
  const { year, month } = parsePlainDate(first);
  const start = weekStart(first, firstDay);
  const last = plainDate({ year, month, day: daysInMonth(year, month) });
  const days: PlainDate[] = [];
  for (let day = start; days.length % 7 !== 0 || day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

const isWeekend = (date: PlainDate) => {
  const wd = weekDayOf(date);
  return wd === 6 || wd === 7;
};

/** The days a view shows (respecting `showWeekends` for week and month views). */
export function daysOf(place: Place, firstDay: WeekDay, showWeekends = true): PlainDate[] {
  if (place.view === "day") return [place.date];
  if (place.view === "fourDays") return Array.from({ length: 4 }, (_, index) => addDays(place.date, index));
  if (place.view === "week") {
    const start = weekStart(place.date, firstDay);
    const all = Array.from({ length: 7 }, (_, index) => addDays(start, index));
    return showWeekends ? all : all.filter((day) => !isWeekend(day));
  }
  if (place.view === "year") {
    const { year } = parsePlainDate(place.date);
    return [plainDate({ year, month: 1, day: 1 }), plainDate({ year, month: 12, day: 31 })];
  }
  if (place.view === "schedule") {
    return Array.from({ length: 90 }, (_, index) => addDays(place.date, index));
  }
  const all = monthDays(place.date, firstDay);
  return showWeekends ? all : all.filter((day) => !isWeekend(day));
}

/** The date the previous or next page of a view starts from. */
export function step(place: Place, direction: 1 | -1): PlainDate {
  if (place.view === "day") return addDays(place.date, direction);
  if (place.view === "fourDays") return addDays(place.date, 4 * direction);
  if (place.view === "week") return addDays(place.date, 7 * direction);
  if (place.view === "year") {
    const { year, month, day } = parsePlainDate(place.date);
    const targetYear = year + direction;
    return plainDate({ year: targetYear, month, day: Math.min(day, daysInMonth(targetYear, month)) });
  }
  if (place.view === "schedule") return addDays(place.date, 30 * direction);
  const { year, month } = parsePlainDate(place.date);
  const index = year * 12 + month - 1 + direction;
  return plainDate({ year: Math.floor(index / 12), month: index % 12 + 1, day: 1 });
}

export interface Placed { id: string; start: Instant; end: Instant; time: EventTime }
interface GridSpan { day: PlainDate; top: number; bottom: number }
interface GridColumn { column: number; columns: number }
/** A timed occurrence on one day: minutes from the day's midnight, and its column among those it overlaps. */
export interface Block<O extends Placed> extends GridSpan, GridColumn { occurrence: O; continues: boolean; continued: boolean }
/** An occurrence in the all-day row: the first day it covers among those shown, how many, and its lane. */
export interface Bar<O extends Placed> { occurrence: O; first: number; span: number; lane: number }

const DAY_MINUTES = 24 * 60;
/** The shortest block drawn, so that a short event can still be read and pressed. */
export const SHORTEST = 15;

/** Map a busy interval in the visible week to its wall-clock spans. Across a fall-back,
 * equal local endpoints can still enclose an hour of busy time. */
export function busyWallTimes(time: ITimeService, zone: TimeZoneId, start: Instant, end: Instant) {
  const from = epochMilliseconds(start), to = epochMilliseconds(end);
  if (from >= to) return [];
  const offset = (ms: number) => time.offsetSeconds(zone, instant(ms)) * 1000;
  const before = offset(from), after = offset(to - 1);
  if (before === after) return [{ start: from + before, end: to + before }];
  let low = from, high = to - 1;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (offset(mid) === before) low = mid;
    else high = mid;
  }
  const spans = [{ start: from + before, end: high + before }, { start: high + after, end: to + after }]
    .sort((a, b) => a.start - b.start);
  if (spans[0].end < spans[1].start) return spans;
  return [{ start: spans[0].start, end: Math.max(spans[0].end, spans[1].end) }];
}

/** Snaps a vertical pixel offset inside a 24-hour time column to 15-minute (or stepMinutes) increments. */
export function snapMinutes(offsetY: number, hourHeight: number, stepMinutes = 15): number {
  const raw = (offsetY / hourHeight) * 60;
  const snapped = Math.round(raw / stepMinutes) * stepMinutes;
  return Math.max(0, Math.min(DAY_MINUTES, snapped));
}

/** Normalizes a dragged minute selection (supporting upward or downward drag) with a minimum duration. */
export function normalizedMinuteRange(anchorMinute: number, currentMinute: number, minDuration = 15): { start: number; end: number } {
  const low = Math.max(0, Math.min(anchorMinute, currentMinute));
  const high = Math.min(DAY_MINUTES, Math.max(anchorMinute, currentMinute));
  if (high - low >= minDuration) return { start: low, end: high };
  const end = Math.min(DAY_MINUTES, low + minDuration);
  const start = Math.max(0, end - minDuration);
  return { start, end };
}

/** Normalizes a dragged date range so `start <= end`. */
export function normalizedDateRange(a: PlainDate, b: PlainDate): { start: PlainDate; end: PlainDate } {
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

/** Computes a moved/resized timed event's new start and end wall-clock timestamps. */
export function movedTimedRange(
  startLocal: LocalDateTime,
  endLocal: LocalDateTime,
  deltaDays: number,
  deltaMinutes: number,
  resizeDeltaMinutes: number,
  zone: TimeZoneId,
): { start: string; end: string; timeZone: TimeZoneId } {
  const pad = (v: number) => String(v).padStart(2, "0");
  const startDay = dateOf(startLocal);
  const startMidnight = localMilliseconds(`${startDay}T00:00:00`);
  const origStartMin = Math.round((localMilliseconds(startLocal) - startMidnight) / 60_000);
  const origDuration = Math.max(15, Math.round((localMilliseconds(endLocal) - localMilliseconds(startLocal)) / 60_000));
  const totalStart = origStartMin + deltaMinutes;
  const dayShift = deltaDays + Math.floor(totalStart / DAY_MINUTES);
  const nextStartMin = ((totalStart % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const nextDuration = Math.max(15, origDuration + resizeDeltaMinutes);
  const nextEndTotal = nextStartMin + nextDuration;
  const endDayShift = dayShift + Math.floor(nextEndTotal / DAY_MINUTES);
  const nextEndMin = nextEndTotal % DAY_MINUTES;
  const nextStartDate = addDays(startDay, dayShift);
  const nextEndDate = addDays(startDay, endDayShift);
  return {
    start: `${nextStartDate}T${pad(Math.floor(nextStartMin / 60))}:${pad(nextStartMin % 60)}:00`,
    end: `${nextEndDate}T${pad(Math.floor(nextEndMin / 60))}:${pad(nextEndMin % 60)}:00`,
    timeZone: zone,
  };
}

const POPOVER_GAP = 12;
const POPOVER_MARGIN = 16;

/** Wrap the choices on narrower screens so the selected slot stays clickable. */
export function quickCreateWidth(anchor: AnchorRect, viewportWidth: number, expanded: boolean) {
  const available = Math.floor(Math.max(anchor.left, viewportWidth - anchor.right)) - POPOVER_MARGIN - POPOVER_GAP;
  return Math.min(expanded ? 700 : 448, Math.max(320, available));
}

/**
 * Places a floating Google Calendar popover next to an anchor rect (preferring left or right with a 12px gap,
 * flipping when space is tight and clamping cleanly inside the viewport).
 */
export function anchoredPopoverPosition(
  anchor: AnchorRect,
  popoverWidth: number,
  popoverHeight: number,
  viewport: { width: number; height: number; panel?: Pick<AnchorRect, "left" | "right"> },
  gap = POPOVER_GAP,
  margin = POPOVER_MARGIN,
): { left: number; top: number } {
  const spaceRight = viewport.width - anchor.right - gap - margin;
  const spaceLeft = anchor.left - gap - margin;
  let left: number;
  if (spaceRight >= popoverWidth) {
    left = anchor.right + gap;
  } else if (spaceLeft >= popoverWidth) {
    left = anchor.left - gap - popoverWidth;
  } else if (viewport.panel) {
    // A day-wide event leaves no side free. Center its details on the calendar, excluding the drawers.
    const center = (viewport.panel.left + viewport.panel.right) / 2;
    left = Math.max(margin, Math.min(center - popoverWidth / 2, viewport.width - margin - popoverWidth));
  } else if (spaceRight >= spaceLeft) {
    left = Math.max(margin, viewport.width - margin - popoverWidth);
  } else {
    left = margin;
  }
  const top = Math.max(margin, Math.min(anchor.top, viewport.height - margin - popoverHeight));
  return { left: Math.round(left), top: Math.round(top) };
}

/** Whether an occurrence goes in the all-day row: an all-day event, or one that lasts a day or more. */
export const inAllDayRow = (occurrence: Placed) => occurrence.time.kind === "allDay" || epochMilliseconds(occurrence.end) - epochMilliseconds(occurrence.start) >= 86_400_000;

/** The dates an occurrence covers on the viewer's wall clock, first and last (inclusive). */
export function datesOf(occurrence: Placed, toLocal: (at: Instant) => LocalDateTime): { first: PlainDate; last: PlainDate } {
  if (occurrence.time.kind === "allDay") return { first: occurrence.time.start, last: addDays(occurrence.time.end, -1) };
  const first = dateOf(toLocal(occurrence.start));
  const endMs = epochMilliseconds(occurrence.end);
  // An event that ends at midnight ends on the day before.
  const last = endMs > epochMilliseconds(occurrence.start) ? dateOf(toLocal(new Date(endMs - 1).toISOString())) : first;
  return { first, last };
}

/** Lays out occurrences for days shown as columns: the all-day row's bars, and the timed blocks with their columns. */
export function layOut<O extends Placed, L extends GridSpan = GridSpan>(
  occurrences: O[], days: PlainDate[], toLocal: (at: Instant) => LocalDateTime, labels: L[] = [],
) {
  const bars: Bar<O>[] = [];
  const blocks: Block<O>[] = [];
  const index = new Map(days.map((day, at) => [day, at]));
  const lanes: number[][] = [];
  for (const occurrence of [...occurrences].sort((left, right) => left.start.localeCompare(right.start) || right.end.localeCompare(left.end))) {
    if (inAllDayRow(occurrence)) {
      const { first, last } = datesOf(occurrence, toLocal);
      const from = first < days[0] ? 0 : index.get(first);
      const to = last > days[days.length - 1] ? days.length - 1 : index.get(last);
      if (from === undefined || to === undefined || last < days[0] || first > days[days.length - 1]) continue;
      let lane = 0;
      while (lanes[lane]?.some((taken) => taken >= from && taken <= to)) lane++;
      (lanes[lane] ??= []).push(...Array.from({ length: to - from + 1 }, (_, offset) => from + offset));
      bars.push({ occurrence, first: from, span: to - from + 1, lane });
      continue;
    }
    const start = localMilliseconds(toLocal(occurrence.start)), end = localMilliseconds(toLocal(occurrence.end));
    for (const day of days) {
      const midnight = localMilliseconds(`${day}T00:00:00`);
      const top = Math.max(0, (start - midnight) / 60_000), bottom = Math.min(DAY_MINUTES, (end - midnight) / 60_000);
      const inside = bottom > top || (start === end && start >= midnight && start < midnight + 86_400_000);
      if (!inside || top >= DAY_MINUTES || bottom < 0) continue;
      blocks.push({ occurrence, day, top, bottom: Math.min(DAY_MINUTES, Math.max(bottom, top + SHORTEST)), column: 0, columns: 1, continues: end > midnight + 86_400_000, continued: start < midnight });
    }
  }
  // Labels share horizontal space with blocks but never add an interval to the calendar.
  const placedLabels = labels.map(label => ({ ...label, column: 0, columns: 1 }));
  const spans = [...blocks, ...placedLabels];
  for (const day of days) {
    const today = spans.filter((block) => block.day === day).sort((left, right) => left.top - right.top || right.bottom - left.bottom);
    let cluster: (GridSpan & GridColumn)[] = [], reach = -1;
    const close = () => { const columns = Math.max(1, ...cluster.map((block) => block.column + 1)); for (const block of cluster) block.columns = columns; cluster = []; };
    for (const block of today) {
      if (block.top >= reach) { close(); reach = -1; }
      const ends: number[] = [];
      for (const other of cluster) ends[other.column] = Math.max(ends[other.column] ?? -1, other.bottom);
      let column = 0;
      while (ends[column] !== undefined && ends[column] > block.top) column++;
      block.column = column;
      cluster.push(block);
      reach = Math.max(reach, block.bottom);
    }
    close();
  }
  return { bars, blocks, labels: placedLabels };
}

/** The occurrences that fall on a date, for a month's cell: all-day ones covering it, and timed ones starting on it. */
export function onDate<O extends Placed>(occurrences: O[], date: PlainDate, toLocal: (at: Instant) => LocalDateTime): O[] {
  return occurrences.filter((occurrence) => {
    const { first, last } = datesOf(occurrence, toLocal);
    return inAllDayRow(occurrence) ? first <= date && date <= last : first === date;
  }).sort((left, right) => Number(inAllDayRow(right)) - Number(inAllDayRow(left)) || left.start.localeCompare(right.start));
}

/** Keep filters and end conditions on imported rules when editing only their interval. */
export function editableRepeat(rule: string | null) {
  if (!rule) return;
  try {
    const parsed = parseRecurrence(rule);
    return { parsed, base: formatRecurrence({ ...parsed, interval: 1 }) };
  } catch { return; }
}

/** The repetition choices of Google Calendar's menu, as RRULEs for an event starting on a date. */
export function repeatChoices(date: PlainDate, timed = false): { id: string; rule: string | null }[] {
  const days = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
  const { day } = parsePlainDate(date);
  const weekDay = weekDayOf(date);
  const nth = Math.ceil(day / 7);
  return [
    { id: "none", rule: null },
    ...(timed ? [{ id: "minutely", rule: "FREQ=MINUTELY" }, { id: "hourly", rule: "FREQ=HOURLY" }] : []),
    { id: "daily", rule: "FREQ=DAILY" },
    { id: "weekly", rule: `FREQ=WEEKLY;BYDAY=${days[weekDay - 1]}` },
    { id: "monthly", rule: `FREQ=MONTHLY;BYDAY=${nth > 4 ? -1 : nth}${days[weekDay - 1]}` },
    { id: "monthDate", rule: "FREQ=MONTHLY" },
    { id: "yearly", rule: "FREQ=YEARLY" },
    { id: "weekdays", rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
  ];
}
