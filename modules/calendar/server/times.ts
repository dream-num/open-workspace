import { occurrenceId, type CalendarEvent } from "@open-workspace/calendar-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, addMinutesToLocal, daysBetween, minutesBetweenLocal, parseDate } from "@open-workspace/intl/days";
import { expand, parseRule } from "@open-workspace/intl/recurrence";
import { time } from "@open-workspace/intl/time";
import { OPEN_END, type StoredEvent } from "./repository.ts";

/*
 * An event's time, worked out on the server (G4; GLB-028 to GLB-031). A timed event keeps its local start and end
 * and its zone; the instants are what they resolve to on this runtime's rules, recorded with the rules' version.
 * An all-day event is dates, never instants. A series is expanded on local time, each occurrence keyed by its
 * local start, and only then does each meet the zone.
 */

const DAY = 86_400_000;
/** The widest offsets there are: an all-day date is somewhere between these. */
const EAST = 14 * 3_600_000;
const WEST = 12 * 3_600_000;
/** How far a series without end is expanded at most for one question. */
const MAX_OCCURRENCES = 2000;

export const rulesVersion = () => time.environment().timeZoneDatabase ?? `icu-${time.environment().icu ?? "unknown"}`;
const ms = (instant: Instant) => time.epochMilliseconds(instant);
const dateMs = (date: string) => { const { year, month, day } = parseDate(date); return Date.UTC(year, month - 1, day); };

/** The instant a timed event's local time stands for, by its policy; a time the policy cannot choose is refused, naming the choices. */
export function instantOf(local: string, zone: TimeZoneId, dst: DstPolicy): Instant {
  const instant = time.toInstant(local, zone, dst);
  if (instant) return instant;
  // An event is not skipped: a person's appointment moves forward rather than vanish.
  return time.toInstant(local, zone, { ...dst, skipped: "shiftForward" })!;
}

/** The span the stores search an event by, wide enough for every zone when it is all day, open when a series never ends. */
export function span(event: Pick<StoredEvent, "allDay" | "start" | "end" | "timeZone" | "startInstant" | "endInstant" | "recurrence" | "dst">): { rangeStart: number; rangeEnd: number } {
  const first = event.allDay ? { start: dateMs(event.start) - EAST, end: dateMs(event.end) + WEST } : { start: ms(event.startInstant!), end: ms(event.endInstant!) };
  if (!event.recurrence) return { rangeStart: first.start, rangeEnd: first.end };
  const rule = parseRule(event.recurrence.rule);
  if (rule.count === undefined && rule.until === undefined) return { rangeStart: first.start, rangeEnd: OPEN_END };
  const starts = expand({ start: event.start, rules: [event.recurrence.rule], rdates: event.recurrence.rdates }, {
    to: event.allDay ? "9999-12-31" : "9999-12-31T00:00", timeZone: event.timeZone, limit: 100_000,
  });
  const last = starts.at(-1) ?? event.start;
  const occurrence = at(event, last);
  return { rangeStart: first.start, rangeEnd: Math.max(first.end, event.allDay ? dateMs(occurrence.end) + WEST : ms(occurrence.endInstant!)) };
}

/** An occurrence's start and end for a local start of the series: the same length on the clock, or the same number of days. */
export function at(event: Pick<StoredEvent, "allDay" | "start" | "end" | "timeZone" | "dst">, start: string): Pick<CalendarEvent, "start" | "end" | "startInstant" | "endInstant"> {
  if (event.allDay) return { start, end: addDays(start, daysBetween(event.start, event.end)) };
  const end = addMinutesToLocal(start, minutesBetweenLocal(event.start, event.end));
  return { start, end, startInstant: instantOf(start, event.timeZone!, event.dst), endInstant: instantOf(end, event.timeZone!, event.dst) };
}

/** Whether an occurrence meets a window: by instants when timed, by the viewer's dates when all day. */
export function meets(occurrence: Pick<CalendarEvent, "allDay" | "start" | "end" | "startInstant" | "endInstant">, window: { from: Instant; to: Instant; days: { from: string; to: string } }) {
  if (occurrence.allDay) return occurrence.start < window.days.to && occurrence.end > window.days.from;
  return ms(occurrence.startInstant!) < ms(window.to) && ms(occurrence.endInstant!) > ms(window.from);
}

/** A window of instants, with the dates it covers for someone in `zone`. */
export function windowOf(from: Instant, to: Instant, zone: TimeZoneId) {
  const start = time.instant(from);
  const end = time.instant(to);
  if (ms(end) <= ms(start)) throw new WorkspaceError("invalid_input", "The window ends after it starts.");
  if (ms(end) - ms(start) > 400 * DAY) throw new WorkspaceError("invalid_input", "A window is at most 400 days long.");
  return { from: start, to: end, days: { from: time.dateOf(start, zone), to: addDays(time.dateOf(time.addToInstant(end, -1), zone), 1) } };
}

/**
 * The occurrences of a series in a window, with its changed occurrences in place of theirs and its taken-out starts
 * left out. Each occurrence is the series with its own id, local start and instants.
 */
export function occurrences(series: StoredEvent, overrides: StoredEvent[], window: ReturnType<typeof windowOf>): StoredEvent[] {
  if (!series.recurrence) return meets(series, window) ? [series] : [];
  const byStart = new Map(overrides.map((entry) => [entry.recurrenceId!, entry]));
  // On the series' own clock, a day wider on each side than any offset, and as long again as one occurrence lasts.
  const length = series.allDay ? daysBetween(series.start, series.end) : Math.ceil(minutesBetweenLocal(series.start, series.end) / 1440);
  const from = series.allDay ? addDays(window.days.from, -1 - length) : addMinutesToLocal(time.toLocal(window.from, series.timeZone!), -1440 * (1 + length));
  const to = series.allDay ? addDays(window.days.to, 1) : addMinutesToLocal(time.toLocal(window.to, series.timeZone!), 1440);
  const starts = expand({ start: series.start, rules: [series.recurrence.rule], exdates: series.recurrence.exdates, rdates: series.recurrence.rdates },
    { from, to, timeZone: series.timeZone, limit: MAX_OCCURRENCES });
  const found: StoredEvent[] = [];
  for (const start of starts) {
    const changed = byStart.get(start);
    if (changed) {
      byStart.delete(start);
      if (changed.status !== "cancelled" && meets(changed, window)) found.push(changed);
      continue;
    }
    const occurrence: StoredEvent = { ...series, ...at(series, start), id: occurrenceId(series.id, start), seriesId: series.id, recurrenceId: start };
    delete occurrence.recurrence;
    if (meets(occurrence, window)) found.push(occurrence);
  }
  // A changed occurrence moved far from where the rule put it is still shown where it is now.
  for (const changed of byStart.values()) if (changed.status !== "cancelled" && meets(changed, window)) found.push(changed);
  return found;
}

/** Whether a local start is one the series has, its taken-out starts aside. */
export function isOccurrence(series: StoredEvent, start: string): boolean {
  if (!series.recurrence) return false;
  const next = series.allDay ? addDays(start, 1) : addMinutesToLocal(start, 1);
  return expand({ start: series.start, rules: [series.recurrence.rule], exdates: series.recurrence.exdates, rdates: series.recurrence.rdates },
    { from: start, to: next, timeZone: series.timeZone, limit: 1 }).includes(start);
}

/** The local start of an occurrence id's suffix, `20261120T090000` or `20261120`, in the series' own form. */
export function startOfOccurrenceId(series: StoredEvent, suffix: string): string | undefined {
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(suffix);
  const local = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(suffix);
  if (series.allDay && date) return `${date[1]}-${date[2]}-${date[3]}`;
  if (!series.allDay && local) return `${local[1]}-${local[2]}-${local[3]}T${local[4]}:${local[5]}:${local[6]}`;
  return undefined;
}

/** The RRULE UNTIL that ends a series just before one of its starts. */
export function untilBefore(series: StoredEvent, start: string): string {
  if (series.allDay) return addDays(start, -1).replace(/-/g, "");
  const instant = time.addToInstant(instantOf(start, series.timeZone!, series.dst), -1000);
  return instant.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** How many occurrences a series has before one of its starts, to carry a COUNT over a split. */
export function countBefore(series: StoredEvent, start: string): number {
  return expand({ start: series.start, rules: [series.recurrence!.rule], rdates: series.recurrence!.rdates }, { to: start, timeZone: series.timeZone, limit: 100_000 }).length;
}

export { dateMs };
