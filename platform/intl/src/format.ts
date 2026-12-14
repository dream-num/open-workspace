import type { Formatters as IcuFormatters } from "intl-messageformat";
import type { LocalDateTime, LocalizationContext, PlainDate, PlainTime } from "@open-workspace/core/localization";
import { atTime, localDateTime, localMilliseconds, parseLocalDateTime } from "./time.ts";

/*
 * Showing values by a context, never by the runtime's defaults (GLB-020, GLB-028). Numbers, dates, lists and
 * relative times follow the format region and its details; times are shown in the context's time zone. The
 * formatters are made once per context and kept in a cache with a bound.
 */

/** An instant, as milliseconds since the epoch or as an ISO 8601 string with its offset. */
export type InstantValue = number | string | Date;

export interface Formatters {
  /** ICU messages use the same number and date formats as values elsewhere on the page. */
  messages: { key: string; formatters: IcuFormatters };
  /** A date and time in the context's zone. `options` may not set `timeZone`: the context decides it. */
  dateTime(value: InstantValue, options?: Omit<Intl.DateTimeFormatOptions, "timeZone">): string;
  number(value: number, options?: Intl.NumberFormatOptions): string;
  list(values: string[], options?: Intl.ListFormatOptions): string;
  relative(value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
  /** The calendar day an instant falls on in the context's zone, as `YYYY-MM-DD`. */
  day(value: InstantValue): string;
  /**
   * A plain date as the region writes it. No zone is involved: a birthday or an all-day event is the same day for
   * every reader, and showing it never moves it through midnight somewhere (GLB-029).
   */
  plainDate(value: PlainDate, options?: Omit<Intl.DateTimeFormatOptions, "timeZone" | "hour" | "minute" | "second" | "timeStyle" | "timeZoneName">): string;
  /** A clock time without a date, as the region writes it. */
  plainTime(value: PlainTime, options?: Omit<Intl.DateTimeFormatOptions, "timeZone" | "dateStyle" | "timeZoneName">): string;
  /** A local date and time as written on the wall, in no zone: shown as it is, never converted. */
  localDateTime(value: LocalDateTime, options?: Omit<Intl.DateTimeFormatOptions, "timeZone" | "timeZoneName">): string;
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
  const numbers = new Map<string, Intl.NumberFormat>();
  const numberFormat = (options: Intl.NumberFormatOptions = {}) => {
    const id = JSON.stringify(options);
    let format = numbers.get(id);
    if (!format) numbers.set(id, format = new Intl.NumberFormat(locale, options));
    return format;
  };
  const plurals = new Map<string, Intl.PluralRules>();
  const dates = new Map<string, Intl.DateTimeFormat>();
  const dateFormat = (options: Intl.DateTimeFormatOptions = {}) => {
    const id = JSON.stringify(options);
    let format = dates.get(id);
    if (!format) dates.set(id, format = new Intl.DateTimeFormat(locale, { ...options, timeZone: context.timeZone }));
    return format;
  };
  // Plain values are shown as they are written: their fields are read as UTC and formatted in UTC, so that no
  // zone, the context's or the runtime's, comes between the value and the text.
  const plains = new Map<string, Intl.DateTimeFormat>();
  const plain = (value: LocalDateTime, options: Intl.DateTimeFormatOptions) => {
    const id = JSON.stringify(options);
    let format = plains.get(id);
    if (!format) plains.set(id, format = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }));
    return format.format(new Date(localMilliseconds(value)));
  };
  const dayFormat = new Intl.DateTimeFormat("en-US", { timeZone: context.timeZone, year: "numeric", month: "2-digit", day: "2-digit", calendar: "iso8601", numberingSystem: "latn" });
  const day = (value: InstantValue) => {
    const parts = Object.fromEntries(dayFormat.formatToParts(toDate(value)).map(({ type, value: part }) => [type, part]));
    return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
  };
  const made: Formatters = {
    messages: { key, formatters: {
      // FormatJS passes ICU options through to the native formatter, including options newer than the TS library.
      getNumberFormat: (_, options) => numberFormat(options as Intl.NumberFormatOptions),
      getDateTimeFormat: (_, options) => dateFormat(options),
      getPluralRules(languages, options) {
        const id = JSON.stringify([languages, options]);
        let rules = plurals.get(id);
        if (!rules) plurals.set(id, rules = new Intl.PluralRules(languages, options));
        return rules;
      },
    } },
    dateTime: (value, options) => dateFormat(options).format(toDate(value)),
    number: (value, options) => numberFormat(options).format(value),
    list: (values, options) => new Intl.ListFormat(locale, options).format(values),
    relative: (value, unit, options) => new Intl.RelativeTimeFormat(locale, options).format(value, unit),
    day,
    plainDate: (value, options) => plain(atTime(value, "00:00"), options && Object.keys(options).length ? options : { dateStyle: "medium" }),
    plainTime: (value, options) => plain(atTime("2000-01-01", value), options && Object.keys(options).length ? options : { timeStyle: "short" }),
    localDateTime: (value, options) => plain(localDateTime(parseLocalDateTime(value)), options && Object.keys(options).length ? options : { dateStyle: "medium", timeStyle: "short" }),
  };
  cache.set(key, made);
  if (cache.size > LIMIT) cache.delete(cache.keys().next().value!);
  return made;
}

/** Format the original currency, including its minor units. Keep unrecognized legacy input visible without guessing a currency. */
export function formatMoney(
  display: Pick<Formatters, "number">, amount: number, currency: string,
  precision: Pick<Intl.NumberFormatOptions, "minimumFractionDigits" | "maximumFractionDigits"> = {},
) {
  const code = currency.trim();
  if (!/^[a-zA-Z]{3}$/.test(code)) return [display.number(amount, precision), code].filter(Boolean).join(" ");
  return display.number(amount, { ...precision, style: "currency", currency: code.toUpperCase() });
}
