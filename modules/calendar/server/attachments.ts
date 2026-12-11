import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { expandSeries, type EventOccurrence } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { MeetAttendeeSync, OriginEvent, OriginEvents } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import { calendarEvents } from "./definitions.ts";
import type { CalendarRepository, EventRecord } from "./repository.ts";

/*
 * What another module attaches to the events a call's origin is held at (R5; CALL_EVENTS in
 * platform/server-core/src/calls.ts). Google Meet attaches a recording "started at the scheduled meeting time" to its
 * meeting's Calendar event ("Record a Hangouts Meet meeting and save it to Google Drive", Google Workspace Updates,
 * 31 October 2017); here an event holds a meeting when it links the meeting among its attachments, as programs give
 * it to calendar.event.create, since the calendar has no conferencing of its own yet (DESIGN.md, Open).
 *
 * Only the organizer's own calendars are looked in, and the change is the organizer's own, so nothing here lets one
 * person change another's calendar. An attachment adds no access: who opens the file is the file's to say (COM-07).
 */

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The most attachments an event keeps, as calendar.event.create and .update accept. */
const MOST = 50;

export function originEvents(options: { repository: CalendarRepository; events: Pick<Events, "publish">; time: ITimeService; now(): number }): OriginEvents {
  const { repository, events, time } = options;

  /** The occurrences of an event around an instant; a rule that cannot be expanded counts as its first occurrence. */
  function around(record: EventRecord, at: number): EventOccurrence[] {
    const window = { from: instant(at - 2 * DAY), to: instant(at + 2 * DAY), viewerZone: "UTC", limit: 100 };
    try { return expandSeries(time, record.series, window); } catch (problem) {
      if (!(problem instanceof WorkspaceError)) throw problem;
      const { recurrence: _rule, ...single } = record.series;
      return expandSeries(time, single, window);
    }
  }
  const under = (record: EventRecord, at: number) =>
    around(record, at).some((occurrence) => epochMilliseconds(occurrence.start) <= at && at < epochMilliseconds(occurrence.end));
  const links = (record: EventRecord, link: { type: string; id: string }) => record.attachments.some((entry) => entry.type === link.type && entry.id === link.id);

  return {
    async attach(context: ExecutionContext, input) {
      const organizer = context.actor.id;
      const calendars = (await repository.calendars(context.workspace, organizer)).map((calendar) => calendar.id);
      if (!calendars.length) return [];
      const held = (await repository.events(context.workspace, calendars, input.at, input.at + 1))
        .filter((record) => links(record, input.origin) && under(record, input.at));
      const attached: OriginEvent[] = [];
      for (const found of held) {
        const done = await repository.atomically(async (store) => {
          const record = await store.event(context.workspace, found.id);
          // Gone, moved to someone else's calendar or unlinked in between: it is not this meeting's event any more.
          if (!record || !calendars.includes(record.calendar) || !links(record, input.origin)) return undefined;
          if (links(record, input.file)) return record;
          if (record.attachments.length >= MOST) return undefined;
          const next: EventRecord = { ...record, attachments: [...record.attachments, { type: input.file.type, id: input.file.id }], version: record.version + 1, updatedAt: options.now() };
          await store.putEvent(next);
          await events.publish(context, calendarEvents.eventUpdated.type, { calendar: next.calendar, event: next.id, version: next.version, scope: "all", fields: ["attachments"] }, { subject: next.calendar });
          return next;
        });
        if (done) attached.push({ calendar: done.calendar, event: done.id, attendees: done.attendees });
      }
      return attached;
    },
    async agenda(workspace, organizer, origin, at) {
      const calendars = (await repository.calendars(workspace, organizer)).map((calendar) => calendar.id);
      if (!calendars.length) return undefined;
      const pivot = at ?? options.now();
      const windowFrom = pivot - 30 * DAY;
      const windowTo = pivot + 30 * DAY;
      const candidates = (await repository.events(workspace, calendars, windowFrom, windowTo))
        .filter((record) => links(record, origin) && record.visibility !== "private");
      if (!candidates.length) return undefined;
      // A pre-existing event can carry the host's agenda alongside the automatically linked schedule.
      // Prefer explicit agenda material among the events for this occurrence.
      const current = candidates.filter(record => under(record, pivot));
      const matching = current.length ? current : candidates;
      const active = matching.find(record => record.createdBy === organizer && record.agenda)
        ?? matching.find(record => record.createdBy === organizer && record.description?.trim())
        ?? matching[0];
      const occs = around(active, pivot);
      const occ = occs.find((entry) => epochMilliseconds(entry.start) <= pivot && pivot < epochMilliseconds(entry.end)) ?? occs[0];
      return {
        calendar: active.calendar,
        event: active.id,
        title: active.title,
        ...(active.description ? { description: active.description } : {}),
        ...(active.agenda ? { agenda: active.agenda } : {}),
        ...(occ ? { start: epochMilliseconds(occ.start), end: epochMilliseconds(occ.end) } : {}),
        attendees: active.attendees,
      };
    },
    async attendingAgents(workspace, organizer, origin, at) {
      const calendars = (await repository.calendars(workspace, organizer)).map((calendar) => calendar.id);
      if (!calendars.length) return [];
      const pivot = at ?? options.now();
      const windowFrom = pivot - 30 * DAY;
      const windowTo = pivot + 30 * DAY;
      const candidates = (await repository.events(workspace, calendars, windowFrom, windowTo))
        .filter((record) => links(record, origin));
      if (!candidates.length) return [];
      const active = candidates.find((record) => under(record, pivot)) ?? candidates[0];
      const occs = around(active, pivot);
      const occ = occs.find((entry) => epochMilliseconds(entry.start) <= pivot && pivot < epochMilliseconds(entry.end)) ?? occs[0];
      const rid = occ?.recurrenceId;
      const byPerson = new Map<string, { response: string; update?: string }>();
      for (const entry of active.responses ?? []) {
        if (entry.recurrenceId === undefined) {
          byPerson.set(entry.person, { response: entry.response, ...(entry.update ? { update: entry.update } : {}) });
        }
      }
      if (rid !== undefined) {
        for (const entry of active.responses ?? []) {
          if (entry.recurrenceId === rid) {
            byPerson.set(entry.person, { response: entry.response, ...(entry.update ? { update: entry.update } : {}) });
          }
        }
      }
      const result: { person: string; update?: string }[] = [];
      for (const [person, info] of byPerson) {
        if (info.response === "agent") {
          result.push({ person, ...(info.update ? { update: info.update } : {}) });
        }
      }
      return result;
    },
  };
}


export async function syncAttachedMeetings(port: MeetAttendeeSync | undefined, context: ExecutionContext, record: EventRecord, cancelled = false) {
  if (!port?.applySchedule) return;
  const attendees = record.attendees.filter(id => !id.startsWith("google-guest:"));
  for (const link of record.attachments) {
    if (link.type !== "meet.meeting") continue;
    await port.applySchedule(context, link.id, { event: record.id, organizer: record.createdBy, title: record.title, series: record.series, attendees, cancelled });
  }
}
