import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocalDateTime, PlainDate, PlainTime, WeekDay } from "@open-workspace/core/localization";

/*
 * Days of the ISO calendar as numbers (G4). A plain date is a day, the same day everywhere (GLB-029), so working
 * with dates needs no time zone and no `Date`: a day is its distance from 1970-01-01, worked out with integer
 * arithmetic, and back. Recurrence rules, business calendars and the calendar's grids count days with these; what a
 * local time is in a zone is time.ts's.
 */

export interface Civil { year: number; month: number; day: number }

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const TIME = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

const pad = (value: number, size = 2) => String(value).padStart(size, "0");
const invalid = (message: string) => new WorkspaceError("invalid_input", message);

export const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
export const daysInMonth = (year: number, month: number) => [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

/** The number of the day, counted from 1970-01-01 (H. Hinnant's days_from_civil). */
export function dayNumber({ year, month, day }: Civil): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** The day a number stands for. */
export function civilOf(number: number): Civil {
  const z = number + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const mp = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

export const isValidCivil = ({ year, month, day }: Civil) => year >= 1 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);

/** A plain date read strictly: `YYYY-MM-DD`, a day that exists. Anything else is refused, never guessed. */
export function parseDate(text: string): Civil {
  const found = DATE.exec(text);
  const civil = found && { year: Number(found[1]), month: Number(found[2]), day: Number(found[3]) };
  if (!civil || !isValidCivil(civil)) throw invalid(`"${text}" is not a calendar date of the form YYYY-MM-DD.`);
  return civil;
}
export const formatDate = ({ year, month, day }: Civil): PlainDate => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

export interface LocalParts extends Civil { hour: number; minute: number; second: number }

/** A local date and time read strictly: `YYYY-MM-DDTHH:MM` or with seconds, without an offset or a zone. */
export function parseLocal(text: string): LocalParts {
  const found = LOCAL.exec(text);
  if (!found) throw invalid(`"${text}" is not a local date and time of the form YYYY-MM-DDTHH:MM, without an offset.`);
  const parts = { year: Number(found[1]), month: Number(found[2]), day: Number(found[3]), hour: Number(found[4]), minute: Number(found[5]), second: Number(found[6] ?? 0) };
  if (!isValidCivil(parts) || parts.hour > 23 || parts.minute > 59 || parts.second > 59) throw invalid(`"${text}" is not a date and time that exists.`);
  return parts;
}
/** The canonical form of a local date and time, to the second: `2026-11-20T09:00:00`. */
export const formatLocal = (parts: LocalParts): LocalDateTime => `${formatDate(parts)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;

export function parseTime(text: string): { hour: number; minute: number; second: number } {
  const found = TIME.exec(text);
  const parts = found && { hour: Number(found[1]), minute: Number(found[2]), second: Number(found[3] ?? 0) };
  if (!parts || parts.hour > 23 || parts.minute > 59 || parts.second > 59) throw invalid(`"${text}" is not a clock time of the form HH:MM.`);
  return parts;
}
export const formatTime = ({ hour, minute, second }: { hour: number; minute: number; second: number }): PlainTime => `${pad(hour)}:${pad(minute)}:${pad(second)}`;

/** The day of the week, Monday 1 to Sunday 7, as ISO 8601 counts. */
export const weekDayOf = (date: PlainDate): WeekDay => (((dayNumber(parseDate(date)) % 7) + 7 + 3) % 7 + 1) as WeekDay;
export const addDays = (date: PlainDate, days: number): PlainDate => formatDate(civilOf(dayNumber(parseDate(date)) + days));
export const daysBetween = (from: PlainDate, to: PlainDate) => dayNumber(parseDate(to)) - dayNumber(parseDate(from));

/** The first day of the week `date` is in, for a week that starts on `firstDay`. */
export function startOfWeek(date: PlainDate, firstDay: WeekDay = 1): PlainDate {
  const back = (weekDayOf(date) - firstDay + 7) % 7;
  return addDays(date, -back);
}

/** A month later or earlier, kept within the month: 31 January and one month is the last day of February. */
export function addMonths(date: PlainDate, months: number): PlainDate {
  const { year, month, day } = parseDate(date);
  const index = year * 12 + (month - 1) + months;
  const next = { year: Math.floor(index / 12), month: (index % 12 + 12) % 12 + 1 };
  return formatDate({ ...next, day: Math.min(day, daysInMonth(next.year, next.month)) });
}

/** The date part of a local date and time. */
export const dateOfLocal = (local: LocalDateTime): PlainDate => local.slice(0, 10);

/** A local date and time moved by whole minutes, on the clock and the calendar alone, with no zone. */
export function addMinutesToLocal(local: LocalDateTime, minutes: number): LocalDateTime {
  const parts = parseLocal(local);
  const total = (dayNumber(parts) * 1440) + parts.hour * 60 + parts.minute + minutes;
  const day = Math.floor(total / 1440);
  const rest = total - day * 1440;
  return formatLocal({ ...civilOf(day), hour: Math.floor(rest / 60), minute: rest % 60, second: parts.second });
}

/** The minutes from one local date and time to another, on the clock: what a person sees between them. */
export function minutesBetweenLocal(from: LocalDateTime, to: LocalDateTime): number {
  const minutes = (local: LocalDateTime) => { const parts = parseLocal(local); return dayNumber(parts) * 1440 + parts.hour * 60 + parts.minute; };
  return minutes(to) - minutes(from);
}
