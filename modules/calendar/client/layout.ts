import type { Instant, LocalDateTime, PlainDate, WeekDay } from "@open-workspace/core/localization";
import { formatRecurrence, parseRecurrence, type EventTime } from "@open-workspace/intl/recurrence";
import { addDays, dateOf, daysInMonth, epochMilliseconds, isPlainDate, localMilliseconds, parsePlainDate, plainDate, weekDayOf } from "@open-workspace/intl/time";

/*
 * Where things go in the grid, worked out apart from drawing them so that it can be tested without a browser. Days are
 * dates on the viewer's wall clock; an occurrence is placed by its instants as that wall clock shows them, except an
 * all-day one, which is placed by its own dates and never moved through midnight (GLB-029).
 */

export type View = "day" | "week" | "month";
export interface Place { view: View; date: PlainDate }

const views: View[] = ["day", "week", "month"];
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

/** The days a view shows. */
export function daysOf(place: Place, firstDay: WeekDay): PlainDate[] {
  if (place.view === "day") return [place.date];
  if (place.view === "week") { const start = weekStart(place.date, firstDay); return Array.from({ length: 7 }, (_, index) => addDays(start, index)); }
  return monthDays(place.date, firstDay);
}

/** The date the previous or next page of a view starts from. */
export function step(place: Place, direction: 1 | -1): PlainDate {
  if (place.view === "day") return addDays(place.date, direction);
  if (place.view === "week") return addDays(place.date, 7 * direction);
  const { year, month } = parsePlainDate(place.date);
  const index = year * 12 + month - 1 + direction;
  return plainDate({ year: Math.floor(index / 12), month: index % 12 + 1, day: 1 });
}

export interface Placed { id: string; start: Instant; end: Instant; time: EventTime }
/** A timed occurrence on one day: minutes from the day's midnight, and its column among those it overlaps. */
export interface Block<O extends Placed> { occurrence: O; day: PlainDate; top: number; bottom: number; column: number; columns: number; continues: boolean; continued: boolean }
/** An occurrence in the all-day row: the first day it covers among those shown, how many, and its lane. */
export interface Bar<O extends Placed> { occurrence: O; first: number; span: number; lane: number }

const DAY_MINUTES = 24 * 60;
/** The shortest block drawn, so that a short event can still be read and pressed. */
export const SHORTEST = 15;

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
export function layOut<O extends Placed>(occurrences: O[], days: PlainDate[], toLocal: (at: Instant) => LocalDateTime): { bars: Bar<O>[]; blocks: Block<O>[] } {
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
  // Blocks that overlap share their day's width, as Google Calendar draws them side by side.
  for (const day of days) {
    const today = blocks.filter((block) => block.day === day).sort((left, right) => left.top - right.top || right.bottom - left.bottom);
    let cluster: Block<O>[] = [], reach = -1;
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
  return { bars, blocks };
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
