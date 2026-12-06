import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { formatRecurrence, localOccurrences, parseRepeatInterval } from "@open-workspace/intl/recurrence";
import { dateOf, epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import { dayOf, isWorking, nextWorking, type WorkingHours } from "./hours.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Only the uniform checks are configurable here. Invitations and per-event reminders have their own clocks. */
export function normalizeWakeSchedule(value: unknown): string {
  if (typeof value !== "string") throw new WorkspaceError("invalid_input", "Choose a recurring interval.");
  const rule = parseRepeatInterval(value);
  if (rule.freq === "MINUTELY" && rule.interval < 1) throw new WorkspaceError("invalid_input", "Allow at least one minute between scheduled checks.");
  if (rule.freq === "YEARLY" && rule.interval > 100 || rule.freq === "MONTHLY" && rule.interval > 1200)
    throw new WorkspaceError("invalid_input", "The interval must be within 100 calendar years.");
  return formatRecurrence(rule);
}

/** Converts a normalized RFC 5545 repeat interval rule into its equivalent minimum interval in minutes. */
export function repeatIntervalMinutes(value: string): number {
  const rule = parseRepeatInterval(value);
  switch (rule.freq) {
    case "MINUTELY": return rule.interval;
    case "HOURLY": return rule.interval * 60;
    case "DAILY": return rule.interval * 24 * 60;
    case "WEEKLY": return rule.interval * 7 * 24 * 60;
    case "MONTHLY": return rule.interval * 28 * 24 * 60;
    case "YEARLY": return rule.interval * 365 * 24 * 60;
  }
}

export function nextScheduledWake(rule: string, anchor: number, from: number, personKey: string, hours: WorkingHours, time: ITimeService, afterWake: boolean): number {
  const { freq, interval } = parseRepeatInterval(rule);
  const spread = createHash("sha256").update(personKey).digest().readUInt32BE(0);
  const zone = hours.timeZone;
  const stagger = (start: number, window: number) => {
    const candidate = start + spread % window;
    return dayOf(start, zone) === dayOf(candidate, zone) && isWorking(hours, candidate) ? candidate : start;
  };
  if (freq === "MINUTELY" || freq === "HOURLY") {
    const duration = interval * (freq === "MINUTELY" ? MINUTE : 60 * MINUTE);
    const phase = spread % duration;
    const slot = Math.floor((from - phase) / duration) * duration + phase + duration;
    const working = isWorking(hours, from);
    if (isWorking(hours, slot) && (duration > DAY || working && (afterWake || dayOf(slot, zone) === dayOf(from, zone)))) return slot;
    // A startup sweep can catch even an opening that ends before the next normal tick.
    const searchFrom = duration > DAY || (working && afterWake) ? slot : from;
    const start = nextWorking(hours, searchFrom, time);
    return start === undefined ? searchFrom + DAY : stagger(start, Math.min(duration, 60 * MINUTE));
  }

  const today = dayOf(from, zone);
  const start = dayOf(anchor, zone) + "T00:00:00";
  for (const occurrence of localOccurrences({ start, recurrence: rule })) {
    const day = dateOf(occurrence);
    if (day < today) continue;
    const midnight = epochMilliseconds(time.dayBounds(day, zone).start);
    // Move an occurrence to the next opening, preserving its nominal weekday or month day for subsequent checks.
    const opening = nextWorking(hours, midnight, time, midnight + 366 * DAY);
    if (opening === undefined) return Math.max(from, midnight) + DAY;
    const due = stagger(opening, 60 * MINUTE);
    if (due > from) return due;
  }
  throw new WorkspaceError("invalid_input", "The calendar has no representable future check.");
}
