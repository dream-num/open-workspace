import type { GoalBinding, ProjectEventSchedule } from "@open-workspace/core/projects";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { createTimeService, icalendarDstPolicy } from "@open-workspace/intl/time";

export type ScheduleFields = Pick<GoalBinding, "space" | "eventSchedule" | "taskSchedule">;
const time = createTimeService();

// The source capability has already checked the viewer. Keep only the fields
// needed for scheduling and relationships, never a message preview or agenda.
export function scheduleFields(type: string, result: unknown, zone: string): ScheduleFields {
  if (type === "chat.conversation") {
    const room = result as {
      kind: string; name?: string; may: { post: { allowed: boolean } };
      people: { id: string; name: string; state?: string; picture?: string }[];
    };
    if (room.kind !== "space" && room.kind !== "group") return {};
    const people = room.people.filter(p => p.name && p.state !== "erased")
      .map(({ id, name, picture }) => ({ id, name, ...(picture && { picture }) }));
    return { space: { name: room.name || people.map(p => p.name).join(", "), people, mayPost: room.may.post.allowed } };
  }
  if (type !== "calendar.event") return {};
  const event = result as Pick<ProjectEventSchedule, "calendar" | "title" | "updatedAt" | "attendees" | "attachments" | "resources"> & {
    time: EventTime; recurrence?: string; rdates?: string[];
  };
  // Calendar resolves exceptions, moved occurrences and single-occurrence grants.
  if (event.recurrence || event.rdates?.length) return {};
  const at = (edge: "start" | "end") => {
    const value = event.time;
    if (value.kind === "instant") return value[edge];
    if (value.kind === "allDay") return time.dayBounds(value[edge], zone).start;
    if (value.kind === "zoned") return time.toInstant(value[edge], value.timeZone, value.dst).instant;
    return time.toInstant(value[edge], zone, icalendarDstPolicy).instant;
  };
  const startAt = at("start"), endAt = at("end");
  if (!startAt || !endAt) return {};
  return { eventSchedule: {
    calendar: event.calendar, title: event.title, updatedAt: event.updatedAt, startAt, endAt, allDay: event.time.kind === "allDay",
    attendees: (event.attendees ?? []).map(({ id }) => ({ id })),
    attachments: (event.attachments ?? []).map(({ type, id }) => ({ type, id })),
    resources: (event.resources ?? []).map(({ id, name, status }) => ({ id, name, status })),
  } };
}
