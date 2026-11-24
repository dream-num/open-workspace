import type { JsonSchema } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { plainDateSchema, plainTimeSchema, timeZoneSchema, type PlainDate, type PlainTime, type TimeZoneId, type WeekDay } from "@open-workspace/core/localization";
import { addDays, daysBetween, parsePlainDate, parsePlainTime, plainDate, plainTime, weekDayOf } from "./time.ts";

/*
 * Working days (GLB-033). The rules of a business calendar are data: the days of the week that are worked, the
 * hours, the public holidays with where they came from, and the organization's own exceptions, which is where a
 * shifted working day lives (a Saturday worked to make a long holiday, a bridge day off). Nothing is inferred from
 * a country: a day is a working day because the rules say so, and the answer names the rule.
 *
 * These are the calculations on such rules, the same on both sides. Who keeps the rules, with their versions, is the
 * calendar module; a result that depends on them says which version it was worked out with, and a later version
 * changes nothing that was already worked out until someone asks what it would change (`deadlineEffects`).
 */

export interface WorkingHours { start: PlainTime; end: PlainTime }
export interface Holiday {
  date: PlainDate;
  name: string;
}
export interface CalendarException {
  date: PlainDate;
  /** Whether the day is worked: `true` makes a day off a working day, `false` the reverse. */
  working: boolean;
  /** Its own hours, for a working day that is not a usual one. */
  hours?: WorkingHours[];
  reason?: string;
}
export interface BusinessCalendarRules {
  /** The zone its days and hours are in. */
  timeZone: TimeZoneId;
  /** The days of the week that are worked, Monday 1 to Sunday 7. */
  workingDays: WeekDay[];
  /** The hours of a working day, in segments that do not overlap: 09:00 to 12:00 and 13:00 to 18:00. */
  hours: WorkingHours[];
  /** The first day these rules hold on, and the day they stop holding on (exclusive). Outside them nothing is a working day. */
  effectiveFrom?: PlainDate;
  effectiveUntil?: PlainDate;
  /** Public holidays, with where the list came from and which edition of it: data, never guessed from a country. */
  holidays: Holiday[];
  holidaySource?: { provider: string; version: string };
  /** The organization's own days: they win over the week and over the holidays. */
  exceptions: CalendarException[];
}
/** Which calendar, at which version: what a schedule or a deadline keeps instead of the rules themselves (GLB-009). */
export interface BusinessCalendarRef { id: string; version: number }

const hoursSchema: JsonSchema = {
  type: "array", maxItems: 12, description: "The hours of a working day, as segments from start to end.",
  items: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: plainTimeSchema, end: plainTimeSchema } },
};
export const businessCalendarRulesSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["timeZone", "workingDays", "hours", "holidays", "exceptions"],
  properties: {
    timeZone: timeZoneSchema,
    workingDays: { type: "array", uniqueItems: true, maxItems: 7, items: { type: "integer", minimum: 1, maximum: 7 }, description: "The days of the week that are worked: Monday is 1, Sunday 7." },
    hours: hoursSchema,
    effectiveFrom: { ...plainDateSchema, description: "The first day these rules hold on." },
    effectiveUntil: { ...plainDateSchema, description: "The day these rules stop holding on: the day after their last day." },
    holidays: {
      type: "array", maxItems: 2000, description: "Public holidays: days off whatever the day of the week.",
      items: { type: "object", additionalProperties: false, required: ["date", "name"], properties: { date: plainDateSchema, name: { type: "string", minLength: 1, maxLength: 200 } } },
    },
    holidaySource: {
      type: "object", additionalProperties: false, required: ["provider", "version"], description: "Where the list of holidays came from, and which edition of it.",
      properties: { provider: { type: "string", minLength: 1, maxLength: 200 }, version: { type: "string", minLength: 1, maxLength: 100 } },
    },
    exceptions: {
      type: "array", maxItems: 2000, description: "The organization's own days, which win over the week and the holidays: a shifted working day, a day off.",
      items: {
        type: "object", additionalProperties: false, required: ["date", "working"],
        properties: { date: plainDateSchema, working: { type: "boolean" }, hours: hoursSchema, reason: { type: "string", maxLength: 500 } },
      },
    },
  },
};
export const businessCalendarRefSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "version"], description: "A business calendar at one of its versions.",
  properties: { id: { type: "string", minLength: 1, maxLength: 128 }, version: { type: "integer", minimum: 1 } },
};

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}
const minutesOf = (time: PlainTime) => { const { hour, minute } = parsePlainTime(time); return hour * 60 + minute; };
function checkedHours(hours: WorkingHours[], where: string): WorkingHours[] {
  const sorted = hours.map(({ start, end }) => ({ start: plainTime(parsePlainTime(start)), end: plainTime(parsePlainTime(end)) })).sort((left, right) => left.start.localeCompare(right.start));
  sorted.forEach((segment, index) => {
    if (minutesOf(segment.end) <= minutesOf(segment.start)) invalid(`${where}: working hours end after they start, on the same day.`);
    if (index && minutesOf(segment.start) < minutesOf(sorted[index - 1].end)) invalid(`${where}: two segments of working hours overlap.`);
  });
  return sorted;
}

/** The rules, checked and in their canonical form: dates and times valid, each day named once, lists in order. */
export function checkedRules(rules: BusinessCalendarRules, isZone: (zone: string) => boolean): BusinessCalendarRules {
  if (!isZone(rules.timeZone)) invalid(`"${rules.timeZone}" is not a time zone known here.`);
  const workingDays = [...new Set(rules.workingDays)].sort((left, right) => left - right);
  if (workingDays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) invalid("Working days are days of the week, Monday 1 to Sunday 7.");
  const once = <T extends { date: PlainDate }>(entries: T[], what: string): T[] => {
    const seen = new Set<string>();
    return entries.map((entry) => {
      const date = plainDate(parsePlainDate(entry.date));
      if (seen.has(date)) invalid(`${date} is named twice among the ${what}.`);
      seen.add(date);
      return { ...entry, date };
    }).sort((left, right) => left.date.localeCompare(right.date));
  };
  const effectiveFrom = rules.effectiveFrom === undefined ? undefined : plainDate(parsePlainDate(rules.effectiveFrom));
  const effectiveUntil = rules.effectiveUntil === undefined ? undefined : plainDate(parsePlainDate(rules.effectiveUntil));
  if (effectiveFrom && effectiveUntil && effectiveUntil <= effectiveFrom) invalid("The rules stop holding after they start to.");
  return {
    timeZone: rules.timeZone, workingDays, hours: checkedHours(rules.hours, "The calendar"),
    ...(effectiveFrom ? { effectiveFrom } : {}), ...(effectiveUntil ? { effectiveUntil } : {}),
    holidays: once(rules.holidays, "holidays"), ...(rules.holidaySource ? { holidaySource: rules.holidaySource } : {}),
    exceptions: once(rules.exceptions, "exceptions").map((exception) => ({ ...exception, ...(exception.hours ? { hours: checkedHours(exception.hours, exception.date) } : {}) })),
  };
}

/** Whether a day is worked, and the rule that says so. */
export interface DayStatus {
  date: PlainDate;
  working: boolean;
  /** `exception`: the organization's own day. `holiday`. `week`: the usual week. `outside`: before or after the rules hold. */
  rule: "exception" | "holiday" | "week" | "outside";
  /** The holiday's name or the exception's reason. */
  name?: string;
  /** The hours worked that day; none on a day off. */
  hours: WorkingHours[];
}
export function dayStatus(rules: BusinessCalendarRules, date: PlainDate): DayStatus {
  const day = plainDate(parsePlainDate(date));
  if ((rules.effectiveFrom && day < rules.effectiveFrom) || (rules.effectiveUntil && day >= rules.effectiveUntil)) return { date: day, working: false, rule: "outside", hours: [] };
  const exception = rules.exceptions.find((entry) => entry.date === day);
  if (exception) return { date: day, working: exception.working, rule: "exception", ...(exception.reason ? { name: exception.reason } : {}), hours: exception.working ? exception.hours ?? rules.hours : [] };
  const holiday = rules.holidays.find((entry) => entry.date === day);
  if (holiday) return { date: day, working: false, rule: "holiday", name: holiday.name, hours: [] };
  const working = rules.workingDays.includes(weekDayOf(day));
  return { date: day, working, rule: "week", hours: working ? rules.hours : [] };
}
export const isWorkingDay = (rules: BusinessCalendarRules, date: PlainDate): boolean => dayStatus(rules, date).working;

/** How far a search for a working day looks before it says there is none: ten years. */
const HORIZON = 3660;

/**
 * The date a number of working days after a date (before it, for a negative number): the start is not counted, so
 * one working day after a Friday is the Monday. Zero gives the date itself when it is worked, else the next that is.
 */
export function addWorkingDays(rules: BusinessCalendarRules, start: PlainDate, days: number): PlainDate {
  if (!Number.isInteger(days)) invalid("Working days are counted in whole days.");
  const step = days < 0 ? -1 : 1;
  let date = plainDate(parsePlainDate(start));
  let left = Math.abs(days);
  if (left === 0) { if (isWorkingDay(rules, date)) return date; left = 1; }
  for (let looked = 0; looked < HORIZON + Math.abs(days) * 7; looked++) {
    date = addDays(date, step);
    if (isWorkingDay(rules, date) && --left === 0) return date;
  }
  throw new WorkspaceError("precondition_failed", "This calendar has no such working day within ten years: check its working days and the dates its rules hold between.");
}

/** How many working days lie from one date to another: the first is not counted and the last is. */
export function workingDaysBetween(rules: BusinessCalendarRules, from: PlainDate, to: PlainDate): number {
  const span = daysBetween(from, to);
  if (Math.abs(span) > HORIZON * 3) invalid("The two dates are too far apart to count working days between.");
  let count = 0;
  for (let offset = 1; offset <= Math.abs(span); offset++) if (isWorkingDay(rules, addDays(from, span < 0 ? -offset : offset))) count++;
  return span < 0 ? -count : count;
}

/** A day whose answer differs between two sets of rules. */
export interface DayChange { date: PlainDate; was: DayStatus; now: DayStatus }
/** The days from `from` up to `until` (exclusive) that one set of rules works and the other does not, or works at other hours. */
export function calendarChanges(was: BusinessCalendarRules, now: BusinessCalendarRules, from: PlainDate, until: PlainDate): DayChange[] {
  const span = daysBetween(from, until);
  if (span < 0 || span > HORIZON) invalid("Changes are listed for a range of up to ten years that ends after it starts.");
  const changes: DayChange[] = [];
  for (let offset = 0; offset < span; offset++) {
    const date = addDays(from, offset);
    const before = dayStatus(was, date), after = dayStatus(now, date);
    if (before.working !== after.working || JSON.stringify(before.hours) !== JSON.stringify(after.hours)) changes.push({ date, was: before, now: after });
  }
  return changes;
}

/** A date worked out in working days, with the calendar version it was worked out by. */
export interface WorkingDayDeadline {
  start: PlainDate;
  workingDays: number;
  due: PlainDate;
  calendar: BusinessCalendarRef;
}
export function deadline(rules: BusinessCalendarRules, calendar: BusinessCalendarRef, start: PlainDate, workingDays: number): WorkingDayDeadline {
  return { start: plainDate(parsePlainDate(start)), workingDays, due: addWorkingDays(rules, start, workingDays), calendar: { id: calendar.id, version: calendar.version } };
}

/** What another version of a calendar would make of a deadline: listed for a person to accept, never applied here. */
export interface DeadlineEffect {
  deadline: WorkingDayDeadline;
  /** The date under the other version. */
  due: PlainDate;
  changed: boolean;
}
/** The deadlines of this calendar, each with the date another version gives it. The deadlines themselves are not touched (GLB-033). */
export function deadlineEffects(deadlines: WorkingDayDeadline[], rules: BusinessCalendarRules, calendar: BusinessCalendarRef): DeadlineEffect[] {
  return deadlines.filter((entry) => entry.calendar.id === calendar.id).map((entry) => {
    const due = addWorkingDays(rules, entry.start, entry.workingDays);
    return { deadline: entry, due, changed: due !== entry.due };
  });
}
