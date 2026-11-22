import type { DstPolicy, Instant, LocalDateTime, TimeZoneId, ZonedSchedule } from "@open-workspace/core/localization";
import { occurrenceKey, type MissedPolicy, type PlannedOccurrence } from "@open-workspace/core/time";
import { addMinutesToLocal } from "./days.ts";
import { expand } from "./recurrence.ts";
import { time as defaultTime, type TimeService } from "./time.ts";

/*
 * Zoned schedules (G4; GLB-031, GLB-032, GLB-034): a local start, a zone, a rule and a policy for daylight saving
 * time, as flows (F3), repeating to-dos and the calendar's series keep them. A planned occurrence is a local time the
 * rule produced, resolved to an instant by the policy; its key is the schedule and the local time, so running it
 * again after a retry, a recovery, a change of daylight saving time or of the zone's rules is seen for what it is.
 */

/** A schedule with its identity and the version of its rule. */
export interface IdentifiedSchedule extends ZonedSchedule { id: string; version: number }

/** The occurrences planned between two instants, `from` included and `to` not, in order. */
export function plannedOccurrences(schedule: IdentifiedSchedule, from: Instant, to: Instant, service: TimeService = defaultTime): PlannedOccurrence[] {
  const zone = service.zone(schedule.timeZone);
  // The window on the clock, a day wider on each side than any offset, then each local time meets the zone.
  const localFrom = addMinutesToLocal(service.toLocal(from, zone), -1440);
  const localTo = addMinutesToLocal(service.toLocal(to, zone), 1440);
  const starts = schedule.recurrence
    ? expand({ start: service.localDateTime(schedule.start), rules: [schedule.recurrence] }, { from: localFrom, to: localTo, timeZone: zone, time: service })
    : [service.localDateTime(schedule.start)].filter((local) => local >= localFrom && local < localTo);
  const low = service.epochMilliseconds(from);
  const high = service.epochMilliseconds(to);
  return starts.map((local) => occurrence(schedule, local, zone, service)).filter((entry) => {
    // A skipped occurrence has no instant: it belongs to the window its local time would have been in.
    const at = entry.instant ? service.epochMilliseconds(entry.instant) : service.epochMilliseconds(service.resolve(entry.local, zone).candidates[0]);
    return at >= low && at < high;
  });
}

function occurrence(schedule: IdentifiedSchedule, local: LocalDateTime, zone: TimeZoneId, service: TimeService): PlannedOccurrence {
  const resolved = service.resolve(local, zone, schedule.dst);
  return {
    schedule: schedule.id, version: schedule.version, local, kind: resolved.kind,
    ...(resolved.instant ? { instant: resolved.instant } : {}), key: occurrenceKey(schedule.id, local),
  };
}

/**
 * What is due now: the occurrences planned after `since` up to `now` that have no run yet (`done` holds their keys),
 * those whose time passed by more than `grace` treated by `missed`. A skipped occurrence is never due.
 */
export function dueOccurrences(schedule: IdentifiedSchedule, options: { since: Instant; now: Instant; done: ReadonlySet<string>; missed: MissedPolicy; graceMs?: number; time?: TimeService }): PlannedOccurrence[] {
  const service = options.time ?? defaultTime;
  const nowMs = service.epochMilliseconds(options.now);
  const end = service.fromEpochMilliseconds(nowMs + 1);
  const waiting = plannedOccurrences(schedule, options.since, end, service).filter((entry) => entry.instant && !options.done.has(entry.key));
  const grace = options.graceMs ?? 60_000;
  const late = waiting.filter((entry) => nowMs - service.epochMilliseconds(entry.instant!) > grace);
  const timely = waiting.filter((entry) => !late.includes(entry));
  const kept = options.missed === "runAll" ? late : options.missed === "runLatest" ? late.slice(-1) : [];
  return [...kept, ...timely];
}

/** The next occurrence after an instant that has an instant to run at, or none when the schedule has ended. */
export function nextOccurrence(schedule: IdentifiedSchedule, after: Instant, service: TimeService = defaultTime): PlannedOccurrence | undefined {
  let from = service.addToInstant(after, 1);
  // A year at a time, for ten years: a schedule that runs less often than that is not one.
  for (let year = 0; year < 10; year++) {
    const to = service.addToInstant(from, 366 * 86_400_000);
    const found = plannedOccurrences(schedule, from, to, service).find((entry) => entry.instant);
    if (found) return found;
    from = to;
  }
  return undefined;
}

/** A future local time kept with the instant it was worked out to, and the policy that chose it. */
export interface KeptLocalTime { key: string; local: LocalDateTime; timeZone: TimeZoneId; instant?: Instant; dst: DstPolicy }

/**
 * Works out kept local times again with this runtime's time zone rules (GLB-034, GAT-18). An instant that has passed
 * stays what it was; a future one whose instant the rules now put elsewhere is listed with both, for the caller to
 * store and announce. A zone the runtime does not know stops the work rather than guess.
 */
export function recalculate(kept: KeptLocalTime[], now: Instant, service: TimeService = defaultTime): { key: string; before?: Instant; after?: Instant }[] {
  const nowMs = service.epochMilliseconds(now);
  const changed: { key: string; before?: Instant; after?: Instant }[] = [];
  for (const entry of kept) {
    if (entry.instant && service.epochMilliseconds(entry.instant) <= nowMs) continue;
    const after = service.resolve(entry.local, entry.timeZone, entry.dst).instant;
    if (after !== entry.instant) changed.push({ key: entry.key, ...(entry.instant ? { before: entry.instant } : {}), ...(after ? { after } : {}) });
  }
  return changed;
}
