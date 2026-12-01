import { dayStatus, type BusinessCalendarRules } from "@open-workspace/intl/business";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";

/*
 * When the agent may wake on its own (WSA-014): within its person's working hours, in their time zone. The hours are
 * the calendar module's, asked through its capability `calendar.freebusy.query` as the person, never read from its
 * tables; a person without hours of their own, or a workspace without the calendar, has Google Calendar's defaults,
 * Monday to Friday from 09:00 to 17:00, in the person's time zone.
 */

export interface WorkingHours {
  timeZone: string;
  /** Monday is 1, Sunday 7. */
  workingDays: number[];
  hours: { start: string; end: string }[];
  source: "calendar" | "default";
  calendar?: string;
}

/** Google Calendar's working hours when a person set none: Monday to Friday, 9 am to 5 pm. */
export const defaultHours = (timeZone: string): WorkingHours => ({ timeZone, workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }], source: "default" });

const FREEBUSY = "calendar.freebusy.query";
const DAY = 24 * 60 * 60_000;
/** How finely the next working minute is searched for. */
const STEP = 5 * 60_000;
const weekDays: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function zoneOk(zone: string) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

/** The weekday, the date and the minute of the day an instant is in a zone. */
export function localParts(at: number, timeZone: string): { weekDay: number; date: string; minute: number } {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((part) => [part.type, part.value]));
  return { weekDay: weekDays[parts.weekday] ?? 1, date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

const minutes = (time: string) => { const [hour, minute] = time.split(":").map(Number); return hour * 60 + minute; };

export function isWorking(hours: WorkingHours, at: number): boolean {
  const { weekDay, minute } = localParts(at, hours.timeZone);
  return hours.workingDays.includes(weekDay) && hours.hours.some((segment) => minute >= minutes(segment.start) && minute < minutes(segment.end));
}

/** The first instant at or after `at` inside working hours, within eight days; undefined for hours with no working time. */
export function nextWorking(hours: WorkingHours, at: number): number | undefined {
  if (!hours.workingDays.length || !hours.hours.length) return undefined;
  const start = Math.ceil(at / STEP) * STEP;
  if (isWorking(hours, at)) return at;
  for (let candidate = start; candidate < at + 8 * DAY; candidate += STEP) if (isWorking(hours, candidate)) return candidate;
  return undefined;
}

/** The day an instant is in, in a zone, as YYYY-MM-DD: what a daily budget counts on. */
export const dayOf = (at: number, timeZone: string) => localParts(at, zoneOk(timeZone) ? timeZone : "UTC").date;

/**
 * The person's working hours, asked of the calendar module as the person. A calendar that is not there, refuses, or
 * gives no hours of the person's own leaves the defaults in the person's zone.
 */
export async function workingHours(registry: Pick<CapabilityRegistry, "execute" | "definitions">, context: ExecutionContext, at: number, requireCalendarAnswer = false): Promise<WorkingHours> {
  const zone = context.localization?.timeZone && zoneOk(context.localization.timeZone) ? context.localization.timeZone : "UTC";
  if (!registry.definitions().some((entry) => entry.id === FREEBUSY)) return defaultHours(zone);
  try {
    const answer = await registry.execute(FREEBUSY, { people: [context.actor.id], from: new Date(at).toISOString(), to: new Date(at + DAY).toISOString() },
      { ...context, actor: { id: context.actor.id, name: context.actor.name, kind: context.actor.kind }, channel: "automation" }) as {
      calendars?: { person?: string; error?: string; workingHours?: { calendar?: string; timeZone: string; workingDays: number[]; hours: { start: string; end: string }[] } }[];
    };
    const result = answer.calendars?.find((entry) => entry.person === context.actor.id);
    if (requireCalendarAnswer && (!result || result.error)) throw new WorkspaceError("unavailable", "The calendar could not confirm this person's working time.", { retryable: true });
    const own = result?.workingHours;
    if (own && zoneOk(own.timeZone) && Array.isArray(own.workingDays) && Array.isArray(own.hours)) return { timeZone: own.timeZone, workingDays: own.workingDays, hours: own.hours, source: "calendar", ...(own.calendar ? { calendar: own.calendar } : {}) };
  } catch (error) {
    if (requireCalendarAnswer) throw error;
    // The calendar could not say: the defaults hold, and the agent still keeps to a working day.
  }
  return defaultHours(zone);
}

/** The first working instant before a deadline, including the actual hours on holidays and exceptional days. */
export async function nextWorkingBefore(registry: Pick<CapabilityRegistry, "execute" | "definitions">, context: ExecutionContext, at: number, until: number) {
  const hours = await workingHours(registry, context, at, true);
  const calendar = hours.calendar ? await registry.execute("calendar.businesscalendar.get", { id: hours.calendar }, context) as { rules: BusinessCalendarRules } : undefined;
  const zone = calendar?.rules.timeZone ?? hours.timeZone;
  let date: string | undefined;
  let segments: WorkingHours["hours"] = [];
  // Calendar segments have minute precision. Walking instants also visits both occurrences of a repeated local hour.
  for (let candidate = at; candidate < until; candidate = (Math.floor(candidate / 60_000) + 1) * 60_000) {
    const local = localParts(candidate, zone);
    if (local.date !== date) {
      date = local.date;
      if (calendar) segments = dayStatus(calendar.rules, date).hours;
      else segments = hours.workingDays.includes(local.weekDay) ? hours.hours : [];
    }
    if (segments.some(segment => local.minute >= minutes(segment.start) && local.minute < minutes(segment.end))) return candidate;
  }
}

export async function workingToday(registry: Pick<CapabilityRegistry, "execute" | "definitions">, context: ExecutionContext, at: number) {
  return await nextWorkingBefore(registry, context, at, at + 1) === at;
}
