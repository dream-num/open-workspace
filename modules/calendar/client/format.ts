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
export const timeRangeText = (start: Instant, end: Instant, zone: TimeZoneId, locale: string) =>
  format(locale, { hour: "numeric", minute: "2-digit", timeZone: zone }).formatRange(new Date(start), new Date(end));
/** Format a time input in the user's hour cycle without moving the selected wall time. */
export function wallClockText(value: string, locale: string): string {
  const [hour, minute] = value.split(":").map(Number);
  return format(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, hour, minute));
}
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

/**
 * An occurrence's time in its own zone, named, where that reads otherwise than on the viewer's clock (G7, GLB-050):
 * `Thursday, December 3, 9:00 – 10:00 AM GMT+8` for an event planned in Shanghai looked at in New York. Nothing for
 * an all-day, floating or instant event, which has no zone of its own, nor where the two clocks agree.
 */
export function ownTimeText(occurrence: { time: EventTime; start: Instant; end: Instant }, zone: TimeZoneId, locale: string): string | undefined {
  if (occurrence.time.kind !== "zoned" || occurrence.time.timeZone === zone) return undefined;
  const options = { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
  const start = new Date(occurrence.start), end = new Date(occurrence.end);
  const own = format(locale, { ...options, timeZone: occurrence.time.timeZone });
  if (own.formatRange(start, end) === format(locale, { ...options, timeZone: zone }).formatRange(start, end)) return undefined;
  return format(locale, { ...options, timeZone: occurrence.time.timeZone, timeZoneName: "short" }).formatRange(start, end);
}

/** Show each UTC offset when an appointment crosses a clock change; a collapsed range can use the wrong start label. */
export function appointmentTime(slot: { start: Instant; end: Instant }, zone: TimeZoneId, locale: string, date = false) {
  const range = format(locale, { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short",
    ...(date && { month: "short", day: "numeric", year: "numeric" }) });
  const start = new Date(slot.start), end = new Date(slot.end);
  if (offsetLabel(zone, start) !== offsetLabel(zone, end)) return `${range.format(start)} – ${range.format(end)}`;
  return range.formatRange(start, end);
}

/** The dialog already identifies the zone. Name both dates or offsets when the range crosses a boundary. */
export function bookingSummary(slot: { start: Instant; end: Instant }, zone: TimeZoneId, locale: string) {
  const start = new Date(slot.start), end = new Date(slot.end);
  if (offsetLabel(zone, start) !== offsetLabel(zone, end)) return appointmentTime(slot, zone, locale, true);
  const day = format(locale, { weekday: "long", month: "long", day: "numeric", timeZone: zone });
  const clock = format(locale, { hour: "numeric", minute: "2-digit", timeZone: zone });
  if (day.format(start) !== day.format(end)) return appointmentTime(slot, zone, locale, true);
  const range = clock.formatRange(start, end).replace(/\s*([AP]M)/g, (_, suffix: string) => suffix.toLowerCase());
  return `${day.format(start)} · ${range}`;
}

export function bookingZone(zone: string, locale: string, instant: string) {
  const part = (name: "long" | "longOffset", language: string) =>
    new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName: name }).formatToParts(Date.parse(instant))
      .find(item => item.type === "timeZoneName")?.value;
  const city = zone.includes("/") ? zone.split("/").at(-1)?.replaceAll("_", " ") : undefined;
  return `(${part("longOffset", "en")}) ${part("long", locale)}${city ? " - " + city : ""}`;
}
