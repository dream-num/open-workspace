import type { DurationParts } from "@open-workspace/automation-contracts/durable";
import type { DstPolicy, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, atTime, dateOf, epochMilliseconds, instant, timeOf, type ITimeService } from "@open-workspace/intl/time";

/*
 * Lengths of time in durable runs (F3; GLB-032). A natural day is not 24 hours where the clocks change, so the days of
 * a duration are counted on the wall clock of a zone, the time of day kept, and the rest is added as exact time: a
 * wait of one day that starts at nine waits until nine the next day, whatever daylight saving time does between.
 */

/** A time the clocks skip moves forward to the first that exists; a time they show twice is the earlier one. */
export const waitPolicy: DstPolicy = { skipped: "shiftForward", repeated: "earlier" };

/** The instant a duration after another ends, its days counted in `zone`. */
export function addDuration(time: ITimeService, from: number, parts: DurationParts, zone: TimeZoneId, policy: DstPolicy = waitPolicy): number {
  let at = from;
  if (parts.days) {
    const local = time.toLocal(instant(from), zone);
    const later = time.toInstant(atTime(addDays(dateOf(local), parts.days), timeOf(local)), zone, policy).instant;
    // A policy that leaves no instant (none of the two the workspace uses here) falls back to whole days of 24 hours.
    at = later ? epochMilliseconds(later) : from + parts.days * 86_400_000;
  }
  return at + parts.ms;
}
