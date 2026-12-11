import { callCapability } from "@open-workspace/client-core/capabilities";
import { createTimeService, epochMilliseconds, icalendarDstPolicy } from "@open-workspace/intl/time";
import type { TimeInput } from "./api";

const clock = createTimeService();

/** Both Calendar composers own the event and attach the same room when saving is retried. */
export async function createEventMeeting(time: TimeInput, timeZone: string, title: string, recurrence: string | null | undefined, invitees: string[]) {
  let start: number | undefined, end: number | undefined;
  if (time.kind === "instant") {
    start = Date.parse(time.start);
    end = Date.parse(time.end);
  } else if (time.kind === "zoned" && time.timeZone) {
    const policy = time.dst ?? icalendarDstPolicy;
    const from = clock.toInstant(time.start, time.timeZone, policy).instant;
    const to = clock.toInstant(time.end, time.timeZone, policy).instant;
    if (from && to) { start = epochMilliseconds(from); end = epochMilliseconds(to); }
  }
  const name = title.trim().slice(0, 200);
  const { meeting } = await callCapability<{ meeting: { id: string } }>("meet.meeting.create", {
    calendarEvent: false, timeZone,
    ...(name ? { title: name } : {}),
    ...(start !== undefined && end !== undefined && Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : {}),
    ...(recurrence && recurrence.length <= 500 ? { recurrence } : {}),
    ...(invitees.length ? { invitees } : {}),
  });
  return meeting.id;
}
