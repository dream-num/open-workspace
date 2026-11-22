import { WorkspaceError } from "@open-workspace/core/errors";
import type { PlainDate } from "@open-workspace/core/localization";
import type { BusinessCalendar, DeadlineEffect, WorkingDayDeadline } from "@open-workspace/core/time";
import { addDays, parseDate, parseTime, weekDayOf } from "./days.ts";

/*
 * Working days on a business calendar (G4; GLB-033, GAT-17). A day is a working day when the calendar names it a
 * shifted working day, or when its weekday works and no holiday takes it; nothing is inferred from a country. Every
 * result names the calendar's id and version it was worked out on, and a newer version only lists what it would
 * change: a result already given is never rewritten without someone deciding to.
 */

/** What is wrong with a business calendar, in words; empty when nothing is. */
export function businessCalendarProblems(calendar: Omit<BusinessCalendar, "version">): string[] {
  const problems: string[] = [];
  if (!calendar.name.trim()) problems.push("A business calendar has a name.");
  if (!calendar.weekdays.length) problems.push("A business calendar has at least one working day in the week.");
  if (calendar.weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) problems.push("The days of the week are numbered 1, Monday, to 7, Sunday.");
  for (const { start, end } of calendar.hours) {
    try {
      const from = parseTime(start);
      const to = parseTime(end);
      if (from.hour * 60 + from.minute >= to.hour * 60 + to.minute) problems.push(`The working hours ${start} to ${end} end before they start.`);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  const seen = new Set<string>();
  for (const day of [...calendar.holidays, ...calendar.workdays]) {
    try { parseDate(day.date); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); continue; }
    if (seen.has(day.date)) problems.push(`${day.date} is named more than once.`);
    seen.add(day.date);
  }
  return problems;
}

export function isWorkingDay(calendar: BusinessCalendar, date: PlainDate): boolean {
  if (calendar.workdays.some((day) => day.date === date)) return true;
  if (calendar.holidays.some((day) => day.date === date)) return false;
  return calendar.weekdays.includes(weekDayOf(date));
}

/** The working day `days` working days after `from` (before it when negative); `from` itself is not counted. */
export function addWorkingDays(calendar: BusinessCalendar, from: PlainDate, days: number): WorkingDayDeadline {
  parseDate(from);
  if (!Number.isInteger(days) || Math.abs(days) > 3660) throw new WorkspaceError("invalid_input", "A count of working days is a whole number of at most 3660.");
  if (!calendar.weekdays.length && !calendar.workdays.length) throw new WorkspaceError("invalid_input", "The calendar has no working days.");
  let date = from;
  let left = Math.abs(days);
  const step = days < 0 ? -1 : 1;
  // A calendar with working days in its week finds one within a week of any day, holidays aside; ten years is a bound no real one reaches.
  for (let guard = 0; left > 0; guard++) {
    if (guard > 3660 * 3) throw new WorkspaceError("invalid_input", "The calendar has too few working days to count that far.");
    date = addDays(date, step);
    if (isWorkingDay(calendar, date)) left--;
  }
  return { from, days, calendar: { id: calendar.id, version: calendar.version }, date };
}

/**
 * What a version of a calendar would make of deadlines worked out on another. Only deadlines of the same calendar
 * are looked at; each is listed with its recalculation and whether the date changes. Nothing is applied.
 */
export function deadlineEffects(calendar: BusinessCalendar, deadlines: WorkingDayDeadline[]): DeadlineEffect[] {
  return deadlines.filter((deadline) => deadline.calendar.id === calendar.id && deadline.calendar.version !== calendar.version).map((deadline) => {
    const recalculated = addWorkingDays(calendar, deadline.from, deadline.days);
    return { deadline, recalculated, changed: recalculated.date !== deadline.date };
  });
}
