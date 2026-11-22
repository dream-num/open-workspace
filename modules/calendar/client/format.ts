import type { LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { parseDate, parseLocal } from "@open-workspace/intl/days";
import { time } from "@open-workspace/intl/time";

/*
 * Dates and times as the person reads them, by their format region (GLB-020). A plain date and a local time are
 * already on the person's clock, so they are drawn from their parts as if in UTC: a date never shifts a day by
 * being shown. Instants are shown in the display zone.
 */

const cache = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = cache.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, options);
    if (cache.size > 200) cache.clear();
    cache.set(key, found);
  }
  return found;
}
const utcOfDate = (date: PlainDate) => { const { year, month, day } = parseDate(date); return Date.UTC(year, month - 1, day); };
const utcOfLocal = (local: LocalDateTime) => { const parts = parseLocal(local); return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute); };

export const formatDate = (locale: string, date: PlainDate, options: Intl.DateTimeFormatOptions) =>
  formatter(locale, { ...options, timeZone: "UTC" }).format(utcOfDate(date));
export const formatLocalTime = (locale: string, local: LocalDateTime, options: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" }) =>
  formatter(locale, { ...options, timeZone: "UTC" }).format(utcOfLocal(local));
export const formatDateParts = (locale: string, date: PlainDate, options: Intl.DateTimeFormatOptions) =>
  formatter(locale, { ...options, timeZone: "UTC" }).formatToParts(utcOfDate(date));

/** An hour of the grid's column of hours: "9 AM" in English, as Google Calendar labels them. */
export const formatHour = (locale: string, hour: number) => formatter(locale, { hour: "numeric", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, hour));

/** A local time range on one day: "9:00 to 10:00 AM". */
export const formatTimeRange = (locale: string, start: LocalDateTime, end: LocalDateTime) =>
  formatter(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).formatRange(utcOfLocal(start), utcOfLocal(end));

/** The offset of a zone as Google Calendar writes it above the hours: "GMT-05", "GMT+09", "GMT+05:30". */
export function zoneOffsetLabel(zone: TimeZoneId, date: PlainDate) {
  const offset = time.offsetOf(time.startOfDay(date, zone), zone);
  if (offset === "+00:00") return "GMT";
  return `GMT${offset.endsWith(":00") ? offset.slice(0, 3) : offset}`;
}

/** A zone's name in the person's language, such as "Japan Standard Time", or its id where the runtime has none. */
export function zoneName(locale: string, zone: TimeZoneId, date: PlainDate) {
  const part = formatter(locale, { timeZone: zone, timeZoneName: "long" }).formatToParts(time.epochMilliseconds(time.startOfDay(date, zone)) + 12 * 3_600_000)
    .find((entry) => entry.type === "timeZoneName")?.value;
  return part ?? zone;
}

/** The title of a view: the month and year it shows, or two when it spans them. */
export function viewTitle(locale: string, days: PlainDate[], month?: PlainDate) {
  if (month) return formatDate(locale, month, { year: "numeric", month: "long" });
  const first = days[0];
  const last = days[days.length - 1];
  if (first.slice(0, 7) === last.slice(0, 7)) return formatDate(locale, first, { year: "numeric", month: "long" });
  return formatter(locale, { year: "numeric", month: "short", timeZone: "UTC" }).formatRange(utcOfDate(first), utcOfDate(last));
}
