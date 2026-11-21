import type { LocalizationContext } from "@open-workspace/core/localization";

/*
 * Showing values by a context, never by the runtime's defaults (GLB-020, GLB-028). Numbers, dates, lists and
 * relative times follow the format region and its details; times are shown in the context's time zone. The
 * formatters are made once per context and kept in a cache with a bound.
 */

/** An instant, as milliseconds since the epoch or as an ISO 8601 string with its offset. */
export type InstantValue = number | string | Date;

export interface Formatters {
  /** A date and time in the context's zone. `options` may not set `timeZone`: the context decides it. */
  dateTime(value: InstantValue, options?: Omit<Intl.DateTimeFormatOptions, "timeZone">): string;
  number(value: number, options?: Intl.NumberFormatOptions): string;
  list(values: string[], options?: Intl.ListFormatOptions): string;
  relative(value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  /** The calendar day an instant falls on in the context's zone, as `YYYY-MM-DD`. */
  day(value: InstantValue): string;
}

const LIMIT = 64;
const cache = new Map<string, Formatters>();

/** The formatting locale with the context's calendar, numbering system and hour cycle as Unicode extensions. */
function localeOf(context: LocalizationContext) {
  const locale = new Intl.Locale(context.formatLocale, {
    calendar: context.calendar, numberingSystem: context.numberingSystem, hourCycle: context.hourCycle,
  });
  return locale.toString();
}

const toDate = (value: InstantValue) => value instanceof Date ? value : new Date(value);

export function formatters(context: LocalizationContext): Formatters {
  const key = `${context.formatLocale}|${context.calendar}|${context.numberingSystem}|${context.hourCycle}|${context.timeZone}`;
  const known = cache.get(key);
  if (known) {
    cache.delete(key);
    cache.set(key, known);
    return known;
  }
  const locale = localeOf(context);
  const dates = new Map<string, Intl.DateTimeFormat>();
  const dateFormat = (options: Intl.DateTimeFormatOptions = {}) => {
    const id = JSON.stringify(options);
    let format = dates.get(id);
    if (!format) dates.set(id, format = new Intl.DateTimeFormat(locale, { ...options, timeZone: context.timeZone }));
    return format;
  };
  const dayFormat = new Intl.DateTimeFormat("en-US", { timeZone: context.timeZone, year: "numeric", month: "2-digit", day: "2-digit", calendar: "iso8601", numberingSystem: "latn" });
  const day = (value: InstantValue) => {
    const parts = Object.fromEntries(dayFormat.formatToParts(toDate(value)).map(({ type, value: part }) => [type, part]));
    return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
  };
  const made: Formatters = {
    dateTime: (value, options) => dateFormat(options).format(toDate(value)),
    number: (value, options) => new Intl.NumberFormat(locale, options).format(value),
    list: (values, options) => new Intl.ListFormat(locale, options).format(values),
    relative: (value, unit, options) => new Intl.RelativeTimeFormat(locale, options).format(value, unit),
    day,
  };
  cache.set(key, made);
  if (cache.size > LIMIT) cache.delete(cache.keys().next().value!);
  return made;
}
