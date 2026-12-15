import type { Instant, TimeZoneId } from "./localization.ts";

/*
 * Arranging meetings from a Chat space (CA6; requirements-agent-host, AGH-250 to AGH-253).
 *
 * Pure contracts and deterministic helpers shared between Chat, Copilot, and Calendar without any module importing
 * another:
 * - `findCommonSlots`: intersects members' free/busy intervals and working hours across time zones (G7, AGH-250) to
 *   propose up to three non-overlapping candidate times. Takes only busy spans and working hours, never event titles
 *   or details (AGP-025).
 * - `asksToArrangeMeeting` / `parseMeetingRequest`: rule-first detection of a member asking the space agent to find a
 *   time (WSA-014, AGH-306).
 * - `draftAgendaFromMessages`: deterministic fallback agenda drafted from audience-checked thread messages (AGH-251).
 */

/** Default meeting length when none is named (30 minutes, Google Calendar's default). */
export const DEFAULT_MEETING_DURATION_MINUTES = 30;
/** Default advance reminder before a meeting in a thread (10 minutes, Google Calendar's default event notification). */
export const DEFAULT_MEETING_REMINDER_MINUTES = 10;
/** Default working days when a member has no personal business calendar (Monday through Friday, ISO 1..5). */
export const DEFAULT_WORKING_DAYS: readonly number[] = [1, 2, 3, 4, 5];
/** Default working hours when a member has no personal business calendar (09:00-17:00, Google Calendar's default). */
export const DEFAULT_WORKING_HOURS: readonly { start: string; end: string }[] = [{ start: "09:00", end: "17:00" }];

export const spaceMeetingStates = ["proposed", "scheduled", "completed", "cancelled"] as const;
export type SpaceMeetingState = (typeof spaceMeetingStates)[number];

export interface SpaceMeetingSlot {
  start: Instant;
  end: Instant;
}

export interface SpaceMeetingSlotView extends SpaceMeetingSlot {
  index: number;
  /** Active members who voted that this slot works for them. */
  votes: string[];
}

export interface SpaceMeetingActionItem {
  text: string;
  owner?: string;
  dueDate?: string;
}

export interface SpaceMeetingView {
  id: string;
  conversation: string;
  thread: string;
  state: SpaceMeetingState;
  title: string;
  durationMinutes: number;
  askedBy: string;
  invitees: string[];
  agenda: string;
  slots: SpaceMeetingSlotView[];
  chosenSlot?: number;
  calendarEventId?: string;
  meetId?: string;
  meetCode?: string;
  meetLink?: string;
  pollMessageId?: string;
  reminderMessageId?: string;
  startMessageId?: string;
  minutesMessageId?: string;
  minutesFileId?: string;
  minutesShare?: "viewer" | "commenter" | "editor";
  reviewMinutesFirst?: boolean;
  hostAgentAppointed?: boolean;
  reminderMinutes?: number;
  createdAt: number;
  updatedAt: number;
  version: number;
}

/**
 * One member's availability for finding a meeting time: ONLY busy spans and working hours, never event titles or
 * details (AGH-250, AGP-025).
 */
export interface PersonAvailability {
  person: string;
  busy: readonly { start: number; end: number }[];
  timeZone: TimeZoneId;
  /** ISO weekdays 1=Monday .. 7=Sunday. Defaults to Mon-Fri. */
  workingDays?: readonly number[];
  /** Local wall-clock windows as HH:MM (or HH:MM:SS). Defaults to 09:00-17:00. */
  hours?: readonly { start: string; end: string }[];
}

export interface LocalWallClock {
  /** YYYY-MM-DD in the person's time zone. */
  date: string;
  /** ISO weekday 1=Monday .. 7=Sunday. */
  weekday: number;
  /** HH:MM in 24-hour local time. */
  time: string;
}

export type WallClockResolver = (epochMs: number, timeZone: TimeZoneId) => LocalWallClock;

const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: TimeZoneId): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Resolves an instant to local YYYY-MM-DD, ISO weekday (1-7), and HH:MM in an IANA time zone. */
export function defaultWallClock(epochMs: number, timeZone: TimeZoneId): LocalWallClock {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
  let year = "1970", month = "01", day = "01", weekday = 1, hour = "00", minute = "00";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "weekday") weekday = weekdayMap[part.value] ?? 1;
    else if (part.type === "hour") hour = part.value === "24" ? "00" : part.value;
    else if (part.type === "minute") minute = part.value;
  }
  return { date: `${year}-${month}-${day}`, weekday, time: `${hour}:${minute}` };
}

const MINUTE = 60_000;
const DAY = 86_400_000;

function hhmm(value: string): string {
  return value.slice(0, 5);
}

function insideWorkingHours(clock: WallClockResolver, startMs: number, endMs: number, person: PersonAvailability): boolean {
  const days = person.workingDays ?? DEFAULT_WORKING_DAYS;
  const windows = person.hours ?? DEFAULT_WORKING_HOURS;
  if (!days.length || !windows.length) return false;
  // Check start and the last minute of the slot, plus every 15-minute sample inside (handles DST transitions & midnight crossings).
  const checkPoints: number[] = [startMs];
  for (let at = startMs + 15 * MINUTE; at < endMs - MINUTE; at += 15 * MINUTE) checkPoints.push(at);
  checkPoints.push(endMs - MINUTE);
  const first = clock(startMs, person.timeZone);
  if (!days.includes(first.weekday)) return false;
  const last = clock(endMs - MINUTE, person.timeZone);
  if (last.date !== first.date) return false;
  // Find a single working window that contains the entire meeting on that local day.
  const endWall = clock(endMs, person.timeZone);
  const endTime = endWall.date === first.date ? endWall.time : "24:00";
  const matching = windows.find((window) => first.time >= hhmm(window.start) && endTime <= hhmm(window.end));
  if (!matching) return false;
  for (const point of checkPoints) {
    const sample = clock(point, person.timeZone);
    if (!days.includes(sample.weekday) || sample.time < hhmm(matching.start) || sample.time >= hhmm(matching.end)) return false;
  }
  return true;
}

function overlapsBusy(startMs: number, endMs: number, busy: readonly { start: number; end: number }[]): boolean {
  for (const block of busy) {
    if (block.start < endMs && block.end > startMs) return true;
  }
  return false;
}

export interface FindSlotsOptions {
  from: number;
  to: number;
  durationMinutes: number;
  people: readonly PersonAvailability[];
  maxSlots?: number;
  stepMinutes?: number;
  /** Reference time zone used to prefer spreading candidate slots across distinct days. */
  referenceZone?: TimeZoneId;
  wallClock?: WallClockResolver;
}

/**
 * Finds up to `maxSlots` (default 3) non-overlapping candidate meeting slots that are free for every person in
 * `people` and strictly inside every person's working hours in their own time zone (AGH-250, HAT-92).
 * Prefers spreading options across distinct days when possible, then fills remaining non-overlapping openings.
 */
export function findCommonSlots(options: FindSlotsOptions): SpaceMeetingSlot[] {
  const maxSlots = options.maxSlots ?? 3;
  const durationMs = Math.max(15, Math.min(480, Math.round(options.durationMinutes))) * MINUTE;
  const stepMs = (options.stepMinutes ?? (options.durationMinutes % 30 === 0 ? 30 : 15)) * MINUTE;
  const clock = options.wallClock ?? defaultWallClock;
  const referenceZone = options.referenceZone ?? options.people[0]?.timeZone ?? "UTC";
  if (!options.people.length || options.to - options.from < durationMs || maxSlots <= 0) return [];

  const alignedStart = Math.ceil(options.from / stepMs) * stepMs;
  const candidates: { start: number; end: number; day: string }[] = [];
  // Scan at most 30 days so pathological inputs stay bounded.
  const limit = Math.min(options.to, alignedStart + 30 * DAY);

  for (let start = alignedStart; start + durationMs <= limit; start += stepMs) {
    const end = start + durationMs;
    if (options.people.some((person) => overlapsBusy(start, end, person.busy))) continue;
    if (!options.people.every((person) => insideWorkingHours(clock, start, end, person))) continue;
    candidates.push({ start, end, day: clock(start, referenceZone).date });
    // Enough candidates to choose up to maxSlots spread across distinct days.
    if (candidates.length >= 200) break;
  }

  if (!candidates.length) return [];

  // Pass 1: pick the earliest candidate on distinct local days first.
  const chosen: { start: number; end: number; day: string }[] = [];
  const usedDays = new Set<string>();
  for (const candidate of candidates) {
    if (chosen.length >= maxSlots) break;
    if (usedDays.has(candidate.day)) continue;
    usedDays.add(candidate.day);
    chosen.push(candidate);
  }

  // Pass 2: if fewer than maxSlots distinct days had openings, fill with non-overlapping slots on the same days.
  if (chosen.length < maxSlots) {
    for (const candidate of candidates) {
      if (chosen.length >= maxSlots) break;
      if (chosen.some((kept) => kept.start < candidate.end && kept.end > candidate.start)) continue;
      chosen.push(candidate);
    }
  }

  chosen.sort((left, right) => left.start - right.start);
  return chosen.map((slot) => ({ start: new Date(slot.start).toISOString(), end: new Date(slot.end).toISOString() }));
}

/**
 * Rule-first detector for a member asking the space agent to arrange or find a time for a meeting (WSA-014, AGH-250).
 */
export function asksToArrangeMeeting(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return /\b(find\s+(us\s+)?\d+\s*(min(ute)?s?|hr|hours?)|find\s+(us\s+)?(a\s+)?time\b|(arrange|schedule|book)\s+(us\s+)?(a\s+)?(\d+\s*(min(ute)?s?|hr|hours?)\s+)?(meeting|call|sync|time))\b/iu.test(cleaned)
    || /(安排|约|订)(一个|个|一下)?(会|会议|通话|时间)|找(一个|个|一下)?.{0,10}(分钟|小时|半小时).{0,10}(时间|开会|会议)/u.test(cleaned);
}

/** Extracts duration and time window from a member's meeting request message. */
export function parseMeetingRequest(text: string, nowMs: number): { durationMinutes: number; from: number; to: number; title?: string } {
  let durationMinutes = DEFAULT_MEETING_DURATION_MINUTES;
  const minMatch = text.match(/(\d{1,3})\s*(?:min(?:ute)?s?|m\b|分钟)/iu);
  const hourMatch = text.match(/(\d{1,2})\s*(?:hours?|hrs?|小时)/iu);
  if (minMatch) durationMinutes = Math.max(15, Math.min(480, Number(minMatch[1])));
  else if (hourMatch) durationMinutes = Math.max(15, Math.min(480, Number(hourMatch[1]) * 60));
  else if (/半小时|half\s+an?\s+hour/iu.test(text)) durationMinutes = 30;

  let from = nowMs;
  let to = nowMs + 7 * DAY;
  if (/\bnext\s+week\b|下周/u.test(text)) {
    from = nowMs + 3 * DAY;
    to = nowMs + 14 * DAY;
  } else if (/\btomorrow\b|明天/u.test(text)) {
    from = nowMs + 12 * 3_600_000;
    to = nowMs + 3 * DAY;
  } else if (/\btoday\b|今天/u.test(text)) {
    to = nowMs + 2 * DAY;
  }

  const aboutMatch = text.match(/\b(?:about|for|on|regarding)\s+([^.!?\n]{3,80})/iu) ?? text.match(/(?:讨论|关于)([^。！？\n]{2,60})/u);
  const title = aboutMatch?.[1]?.trim().replace(/\s+/g, " ");
  return { durationMinutes, from, to, ...(title ? { title } : {}) };
}

/**
 * Deterministic agenda drafted from audience-checked thread messages when no model is configured (AGH-251).
 */
export function draftAgendaFromMessages(messages: readonly { author: string; text: string }[], title?: string): string {
  const points: string[] = [];
  for (const message of messages) {
    const line = message.text.replace(/\s+/g, " ").trim();
    if (!line || asksToArrangeMeeting(line)) continue;
    const clipped = line.length > 160 ? `${line.slice(0, 157)}...` : line;
    if (!points.includes(clipped)) points.push(clipped);
    if (points.length >= 5) break;
  }
  if (!points.length) return title ? `• Discuss ${title}` : "• Align on the thread's open points and next steps";
  return points.map((point) => `• ${point}`).join("\n");
}
