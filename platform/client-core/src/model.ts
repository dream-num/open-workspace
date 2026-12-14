import { addDays, createTimeService, epochMilliseconds, instant } from "@open-workspace/intl/time";
// The file model is shared with the workspace server, which keeps the same catalog by the same rules.
import type { FileCapabilities } from "@open-workspace/core/access";
import type { FileAccess, WorkspaceFile as Entry } from "@open-workspace/core/files";
import { getLocale } from "./i18n";
import type { InstantValue } from "@open-workspace/intl/format";
import { displayFormats, displayTimeZone } from "./localization";
export * from "@open-workspace/core/files";

/**
 * A file as this page has it. From the workspace server it also says whose it is and what this person may do
 * with it (W5); a workspace kept in the browser has one person, who may do everything.
 */
export type WorkspaceFile = Entry & Partial<FileAccess>;

/** Whether the person may do something to a file, as the server worked it out. The page never works it out itself. */
export const can = (file: WorkspaceFile, what: keyof FileCapabilities) => file.capabilities?.[what] ?? true;
/** Whether the file is the person's own. */
export const isMine = (file: WorkspaceFile) => file.owner?.me ?? true;

const timeService = createTimeService();

/** Use the same calendar for labels and filters. Consecutive midnights can be 23 or 25 hours apart. */
export function activityCalendar(now = Date.now(), zone = displayTimeZone()) {
  const day = (at: number) => timeService.toLocal(instant(at), zone).slice(0, 10);
  const today = day(now);
  const year = Number(today.slice(0, 4));
  const start = (date: string) => epochMilliseconds(timeService.dayBounds(date, zone).start);
  return {
    day, today, year,
    daysAgo: (count: number) => start(addDays(today, -count)),
    yearStart: (offset: number) => start(`${year + offset}-01-01`),
  };
}

export function formatDate(time: number) {
  return displayDate(time, "en", { month: "short", day: "numeric", year: "numeric" });
}

export function displayDateFormatter(locale: string, options: Omit<Intl.DateTimeFormatOptions, "timeZone">): (time: number) => string {
  const formats = displayFormats();
  return formats ? (time) => formats.dateTime(time, options) : new Intl.DateTimeFormat(locale, options).format;
}

export function displayDate(time: InstantValue, locale: string, options: Omit<Intl.DateTimeFormatOptions, "timeZone">) {
  return displayDateFormatter(locale, options)(typeof time === "number" ? time : new Date(time).getTime());
}

export function displayDateTime(time: InstantValue, locale = getLocale()) {
  return displayDate(time, locale, { dateStyle: "medium", timeStyle: "medium" });
}

/** The time for something that happened today and the date otherwise, as the Google home screens show activity. */
export function formatActivity(time: number, locale: string) {
  const formats = displayFormats();
  const today = formats ? formats.day(Date.now()) === formats.day(time) : new Date().toDateString() === new Date(time).toDateString();
  return displayDate(time, locale, today ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", year: "numeric" });
}

/** How a file list dates activity: the time for today, the day within this year, and the full date before that. */
export function formatWhen(time: number, locale: string) {
  const now = new Date();
  const then = new Date(time);
  const formats = displayFormats();
  const today = formats ? formats.day(now) : now.toDateString();
  const when = formats ? formats.day(then) : then.toDateString();
  const sameYear = formats ? today.slice(0, 4) === when.slice(0, 4) : now.getFullYear() === then.getFullYear();
  return displayDate(time, locale, today === when ? { hour: "numeric", minute: "2-digit" }
    : sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
