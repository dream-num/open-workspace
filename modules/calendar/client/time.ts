import type { CalendarEvent } from "@open-workspace/calendar-contracts";
import type { Instant, LocalDateTime, PlainDate, TimeZoneId, WeekDay } from "@open-workspace/core/localization";
import { addDays, addMonths, daysBetween, daysInMonth, minutesBetweenLocal, parseDate, startOfWeek, weekDayOf } from "@open-workspace/intl/days";
import { time } from "@open-workspace/intl/time";

/*
 * The page's time (G4): what it shows is worked out here, in the person's display zone, on the browser's Temporal;
 * what is stored is worked out on the server and never sent back from what is shown. A view is a range of dates in
 * the display zone, asked of the server as the instants those dates start and end at.
 */

export type ViewKind = "day" | "week" | "month" | "agenda";
export const views: ViewKind[] = ["day", "week", "month", "agenda"];

export interface Range { days: PlainDate[]; from: Instant; to: Instant }

/** The dates a view shows around a date. The month view shows whole weeks; the schedule a few weeks from the date. */
export function rangeOf(view: ViewKind, date: PlainDate, zone: TimeZoneId, firstDay: WeekDay): Range {
  let first: PlainDate;
  let count: number;
  if (view === "day") { first = date; count = 1; }
  else if (view === "week") { first = startOfWeek(date, firstDay); count = 7; }
  else if (view === "month") {
    const { year, month } = parseDate(date);
    first = startOfWeek(`${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`, firstDay);
    const last = addDays(addMonths(`${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`, 1), -1);
    count = Math.ceil((daysBetween(first, last) + 1) / 7) * 7;
  } else { first = date; count = 28; }
  const days = Array.from({ length: count }, (_, index) => addDays(first, index));
  return { days, from: time.startOfDay(first, zone), to: time.startOfDay(addDays(first, count), zone) };
}

/** The date a view moves to with the arrows. */
export function step(view: ViewKind, date: PlainDate, direction: 1 | -1): PlainDate {
  if (view === "day") return addDays(date, direction);
  if (view === "week") return addDays(date, 7 * direction);
  if (view === "month") return addMonths(date, direction);
  return addDays(date, 28 * direction);
}

export const today = (zone: TimeZoneId): PlainDate => time.dateOf(time.fromEpochMilliseconds(Date.now()), zone);
export const nowLocal = (zone: TimeZoneId): LocalDateTime => time.toLocal(time.fromEpochMilliseconds(Date.now()), zone);

/** Where a timed event sits on a day of the grid, in minutes from the day's start on the person's clock. */
export interface Placed { event: CalendarEvent; day: PlainDate; top: number; bottom: number; column: number; columns: number; continues: boolean; continued: boolean }

/** A timed event's local start and end on the person's clock. */
export function shownTimes(event: CalendarEvent, zone: TimeZoneId) {
  return { start: time.toLocal(event.startInstant!, zone), end: time.toLocal(event.endInstant!, zone) };
}

/** Whether an event belongs in the row above the hours: all day, or timed and a day long or more. */
export const inAllDayRow = (event: CalendarEvent, zone: TimeZoneId) => {
  if (event.allDay) return true;
  const { start, end } = shownTimes(event, zone);
  return minutesBetweenLocal(start, end) >= 1440;
};

/** Timed events laid out in the columns of each day: overlapping ones side by side, as Google Calendar does. */
export function layOut(events: CalendarEvent[], days: PlainDate[], zone: TimeZoneId): Placed[] {
  const placed: Placed[] = [];
  for (const day of days) {
    const pieces: Placed[] = [];
    for (const event of events) {
      if (inAllDayRow(event, zone)) continue;
      const { start, end } = shownTimes(event, zone);
      const startDay = start.slice(0, 10);
      const endDay = end.slice(0, 10);
      if (day < startDay || day > endDay || (day === endDay && end.slice(11) === "00:00:00" && day !== startDay)) continue;
      const top = day === startDay ? minutesBetweenLocal(`${day}T00:00:00`, start) : 0;
      const bottom = day === endDay ? minutesBetweenLocal(`${day}T00:00:00`, end) : 1440;
      pieces.push({ event, day, top, bottom: Math.max(bottom, top + 15), column: 0, columns: 1, continues: day !== endDay && !(day === addDays(endDay, -1) && end.slice(11) === "00:00:00"), continued: day !== startDay });
    }
    pieces.sort((left, right) => left.top - right.top || (right.bottom - right.top) - (left.bottom - left.top));
    // Clusters of overlapping events share the day's width; each takes the first free column.
    let cluster: Placed[] = [];
    let clusterEnd = -1;
    const close = () => { const columns = Math.max(1, ...cluster.map((piece) => piece.column + 1)); for (const piece of cluster) piece.columns = columns; cluster = []; };
    for (const piece of pieces) {
      if (piece.top >= clusterEnd) { close(); clusterEnd = -1; }
      const taken = new Set(cluster.filter((other) => other.bottom > piece.top).map((other) => other.column));
      let column = 0;
      while (taken.has(column)) column++;
      piece.column = column;
      cluster.push(piece);
      clusterEnd = Math.max(clusterEnd, piece.bottom);
    }
    close();
    placed.push(...pieces);
  }
  return placed;
}

/** The dates an all-day row entry covers within the view, for a bar across them. */
export function daysCovered(event: CalendarEvent, zone: TimeZoneId): { first: PlainDate; last: PlainDate } {
  if (event.allDay) return { first: event.start, last: addDays(event.end, -1) };
  const { start, end } = shownTimes(event, zone);
  const last = end.slice(11) === "00:00:00" ? addDays(end.slice(0, 10), -1) : end.slice(0, 10);
  return { first: start.slice(0, 10), last };
}

export const minutesOf = (local: LocalDateTime) => Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
export const localAt = (day: PlainDate, minutes: number): LocalDateTime =>
  `${day}T${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;

/** The Nth weekday of its month, from the start (1 to 5) and whether it is the last one, for "the third Friday". */
export function weekdayPosition(date: PlainDate) {
  const { day, year, month } = parseDate(date);
  const length = daysInMonth(year, month);
  return { ordinal: Math.ceil(day / 7), last: day + 7 > length, weekday: weekDayOf(date) };
}

export { addDays, daysBetween, minutesBetweenLocal, weekDayOf };
export { time };
