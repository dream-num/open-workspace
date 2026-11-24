import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { addDays, parsePlainDate } from "@open-workspace/intl/time";

/*
 * Dates and times as the person's language writes them. A date is written as a date, at noon on a clock with no zone,
 * so that it is never moved to the day before or after by being written (GLB-029); an instant is written on the
 * viewer's wall clock, in their zone.
 */

const cache = new Map<string, Intl.DateTimeFormat>();
function format(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = cache.get(key);
  if (!found) cache.set(key, found = new Intl.DateTimeFormat(locale, options));
  return found;
}
const noon = (date: PlainDate) => { const { year, month, day } = parsePlainDate(date); return Date.UTC(year, month - 1, day, 12); };

export const dateText = (date: PlainDate, locale: string, options: Intl.DateTimeFormatOptions) => format(locale, { ...options, timeZone: "UTC" }).format(noon(date));
export const datesText = (first: PlainDate, last: PlainDate, locale: string, options: Intl.DateTimeFormatOptions) =>
  first === last ? dateText(first, locale, options) : format(locale, { ...options, timeZone: "UTC" }).formatRange(noon(first), noon(last));
export const timeText = (at: Instant, zone: TimeZoneId, locale: string) => format(locale, { hour: "numeric", minute: "2-digit", timeZone: zone }).format(new Date(at));
/** An hour of the day for the grid's left column: 1 AM, 13 时. */
export const hourText = (hour: number, locale: string) => format(locale, { hour: "numeric", timeZone: "UTC" }).format(Date.UTC(2026, 0, 1, hour));

/** When an occurrence is, in one line: its dates for an all-day one, else its day and times on the viewer's clock. */
export function whenText(occurrence: { time: EventTime; start: Instant; end: Instant }, zone: TimeZoneId, locale: string): string {
  if (occurrence.time.kind === "allDay") return datesText(occurrence.time.start, addDays(occurrence.time.end, -1), locale, { weekday: "long", month: "long", day: "numeric" });
  return format(locale, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: zone }).formatRange(new Date(occurrence.start), new Date(occurrence.end));
}

/** The zone's offset as Google Calendar labels the grid's corner: GMT-05, GMT+0530. */
export function offsetLabel(zone: TimeZoneId, at: Date): string {
  const part = format("en-US", { timeZoneName: "shortOffset", timeZone: zone }).formatToParts(at).find((entry) => entry.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d+)(?::(\d+))?/.exec(part);
  return match ? `GMT${match[1]}${match[2].padStart(2, "0")}${match[3] ?? ""}` : "GMT";
}
