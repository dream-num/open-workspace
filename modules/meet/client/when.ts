import type { Instant, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, createTimeService, instant, parsePlainDate, weekDayOf } from "@open-workspace/intl/time";

/*
 * When a meeting is, for the person reading (G7; GLB-028, GLB-050). The meeting keeps its own zone; the page shows it
 * on the reader's clock, in the zone their settings resolved, and names the meeting's own time beside it where the two
 * clocks read differently. Days are the reader's days: a meeting at 01:00 UTC is on one date in New York and on the
 * next in Shanghai. Nothing here uses the browser's own zone unless the reader's settings say to follow it.
 */

const time = createTimeService();

export interface ScheduledMeeting { start?: number; end?: number; timeZone: TimeZoneId; occurrence?: { start: Instant; end?: Instant; local: LocalDateTime } }

/** The calendar date an instant falls on in a zone. */
export const dayIn = (at: number, zone: TimeZoneId): PlainDate => time.toLocal(instant(at), zone).slice(0, 10);
/** Today in a zone. */
export const todayIn = (zone: TimeZoneId): PlainDate => time.today(zone);
/** The week, Sunday first as Google Meet's home shows it, that a date is in. */
export function weekOf(day: PlainDate): PlainDate[] {
  const sunday = addDays(day, -(weekDayOf(day) % 7));
  return Array.from({ length: 7 }, (_, index) => addDays(sunday, index));
}
/** The day of the month of a date, as a number to show. */
export const dayNumber = (day: PlainDate) => parsePlainDate(day).day;

/** When it is held: the occurrence the server named, else its schedule; nothing for a meeting with none. */
export function heldAt(meeting: ScheduledMeeting): { start: number; end?: number } | undefined {
  if (meeting.occurrence) return { start: Date.parse(meeting.occurrence.start), ...(meeting.occurrence.end ? { end: Date.parse(meeting.occurrence.end) } : {}) };
  return meeting.start !== undefined ? { start: meeting.start, ...(meeting.end !== undefined ? { end: meeting.end } : {}) } : undefined;
}

/** The reader's date a meeting is held on. */
export function meetingDay(meeting: ScheduledMeeting, zone: TimeZoneId): PlainDate | undefined {
  const held = heldAt(meeting);
  return held && dayIn(held.start, zone);
}

const cache = new Map<string, Intl.DateTimeFormat>();
function format(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = cache.get(key);
  if (!found) cache.set(key, found = new Intl.DateTimeFormat(locale, options));
  return found;
}
const noon = (day: PlainDate) => { const { year, month, day: date } = parsePlainDate(day); return Date.UTC(year, month - 1, date, 12); };
/** A date as the reader's language writes it, never moved through midnight somewhere (GLB-029). */
export const dateText = (day: PlainDate, locale: string, options: Intl.DateTimeFormatOptions) => format(locale, { ...options, timeZone: "UTC" }).format(noon(day));

/**
 * The time a meeting starts on the reader's clock, and, where the meeting's own zone reads another time, that time
 * with the zone's name: `9:00 PM` and `9:00 AM GMT+8` for a meeting planned in Shanghai read in New York.
 */
export function meetingTime(meeting: ScheduledMeeting, zone: TimeZoneId, locale: string): { time: string; own?: string } | undefined {
  const held = heldAt(meeting);
  if (!held) return undefined;
  const clock = { hour: "numeric", minute: "2-digit" } as const;
  const shown = format(locale, { ...clock, timeZone: zone }).format(held.start);
  if (meeting.timeZone === zone) return { time: shown };
  const there = format(locale, { ...clock, timeZone: meeting.timeZone }).format(held.start);
  const sameDay = dayIn(held.start, zone) === dayIn(held.start, meeting.timeZone);
  if (there === shown && sameDay) return { time: shown };
  return { time: shown, own: format(locale, { ...clock, ...(sameDay ? {} : { weekday: "short" }), timeZone: meeting.timeZone, timeZoneName: "short" }).format(held.start) };
}
