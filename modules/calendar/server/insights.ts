import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { instantSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate, type TimeZoneId } from "@open-workspace/core/localization";
import { dayStatus } from "@open-workspace/intl/business";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { addDays, dateOf, epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { primaryId } from "./access.ts";
import type { CalendarRepository, EventRecord } from "./repository.ts";

/*
 * Personal Time Insights (BP34; CAL-BP-003):
 * Computes personal meeting time breakdown (1:1 vs group vs focus time vs solo vs out-of-office),
 * daily hours, busiest day, top collaborators, and target meeting-hours comparison strictly from
 * the caller's own primary calendar and non-declined invitations.
 */

const DAY = 86_400_000;
const MAX_RANGE = 90 * DAY;

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const query = { ...base, channels: ["http", "mcp", "cli", "automation"], kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;

export const insightsOperation: CapabilityDefinition = {
  ...query,
  id: "calendar.insights.get",
  acts: [{ act: "read", resource: "calendar.calendar" }],
  description: "Computes personal Time Insights for the caller over a period (up to 90 days): total meeting hours, 1:1 vs group vs focus time vs out-of-office breakdown, daily load, busiest day, top collaborators, and optional target comparison.",
  input: {
    type: "object", additionalProperties: false, required: ["from", "to"],
    properties: {
      from: { ...instantSchema, description: "Start instant of the reporting period." },
      to: { ...instantSchema, description: "End instant of the reporting period (at most 90 days after from)." },
      timeZone: { ...timeZoneSchema, description: "IANA time zone for daily buckets. Left out: the caller's own time zone." },
      targetMeetingHoursPerWeek: { type: "number", minimum: 0, maximum: 168, description: "Optional weekly meeting-hour budget to compare actual meeting hours against." },
    },
  },
  output: {
    type: "object", additionalProperties: false,
    required: ["from", "to", "timeZone", "totalMeetingMinutes", "totalMeetingHours", "workingHoursMinutes", "meetingSharePercent", "breakdown", "daily", "topCollaborators"],
    properties: {
      from: instantSchema, to: instantSchema, timeZone: timeZoneSchema,
      totalMeetingMinutes: { type: "integer", minimum: 0 },
      totalMeetingHours: { type: "number", minimum: 0 },
      workingHoursMinutes: { type: "integer", minimum: 0 },
      meetingSharePercent: { type: "number", minimum: 0, maximum: 100 },
      breakdown: {
        type: "object", additionalProperties: false,
        required: ["oneOnOneMinutes", "groupMeetingMinutes", "soloMinutes", "focusTimeMinutes", "outOfOfficeMinutes"],
        properties: {
          oneOnOneMinutes: { type: "integer", minimum: 0 },
          groupMeetingMinutes: { type: "integer", minimum: 0 },
          soloMinutes: { type: "integer", minimum: 0 },
          focusTimeMinutes: { type: "integer", minimum: 0 },
          outOfOfficeMinutes: { type: "integer", minimum: 0 },
        },
      },
      busiestDay: {
        type: "object", additionalProperties: false, required: ["date", "meetingMinutes"],
        properties: { date: plainDateSchema, meetingMinutes: { type: "integer", minimum: 0 } },
      },
      daily: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["date", "meetingMinutes", "focusMinutes", "eventCount"],
          properties: {
            date: plainDateSchema, meetingMinutes: { type: "integer", minimum: 0 },
            focusMinutes: { type: "integer", minimum: 0 }, eventCount: { type: "integer", minimum: 0 },
          },
        },
      },
      topCollaborators: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["id", "name", "minutes", "eventCount"],
          properties: { id: { type: "string" }, name: { type: "string" }, minutes: { type: "integer", minimum: 0 }, eventCount: { type: "integer", minimum: 0 } },
        },
      },
      target: {
        type: "object", additionalProperties: false, required: ["weeklyHours", "actualWeeklyHours", "status"],
        properties: {
          weeklyHours: { type: "number", minimum: 0 },
          actualWeeklyHours: { type: "number", minimum: 0 },
          status: { type: "string", enum: ["under", "at", "over"] },
        },
      },
    },
  } satisfies JsonSchema,
};

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function insightsCapability(options: {
  repository: CalendarRepository;
  time: ITimeService;
  memberships?: Memberships;
  timeInsightsEnabled: (workspace: string) => Promise<boolean>;
}): Capability {
  const { repository, time, memberships, timeInsightsEnabled } = options;
  return {
    definition: insightsOperation,
    async run(raw, context: ExecutionContext) {
      const input = raw as { from: Instant; to: Instant; timeZone?: TimeZoneId; targetMeetingHoursPerWeek?: number };
      if (!await timeInsightsEnabled(context.workspace)) {
        throw new WorkspaceError("not_enabled", "Time Insights is turned off for your organization. An administrator can enable it in Admin › Apps › Calendar.");
      }
      const from = epochMilliseconds(input.from), to = epochMilliseconds(input.to);
      if (to <= from) throw new WorkspaceError("invalid_input", "to must be later than from.");
      if (to - from > MAX_RANGE) throw new WorkspaceError("invalid_input", "Ask for at most 90 days of Time Insights at a time.");
      const zone = input.timeZone ?? context.localization?.timeZone;
      if (!zone || !time.isZone(zone)) throw new WorkspaceError("invalid_input", "Name a valid IANA time zone.");
      const me = context.actor.id;
      const myCalendar = primaryId(me);
      const [ownEvents, invitedEvents, businessCal] = await Promise.all([
        repository.events(context.workspace, [myCalendar], from, to),
        repository.invitations(context.workspace, me, from, to),
        repository.businessCalendar(context.workspace, `person:${me}`),
      ]);
      const businessVersion = businessCal
        ? await repository.businessCalendarVersion(context.workspace, businessCal.id, businessCal.version)
        : undefined;

      const combined = new Map<string, EventRecord>();
      for (const ev of ownEvents) combined.set(ev.id, ev);
      for (const ev of invitedEvents) if (!combined.has(ev.id)) combined.set(ev.id, ev);

      const firstDay = dateOf(time.toLocal(instant(from), zone));
      const lastDay = dateOf(time.toLocal(instant(Math.max(from, to - 1)), zone));
      const dailyMap = new Map<PlainDate, { date: PlainDate; meetingMinutes: number; focusMinutes: number; eventCount: number }>();
      let cursor = firstDay;
      while (cursor <= lastDay) {
        dailyMap.set(cursor, { date: cursor, meetingMinutes: 0, focusMinutes: 0, eventCount: 0 });
        cursor = addDays(cursor, 1);
      }

      let oneOnOneMinutes = 0;
      let groupMeetingMinutes = 0;
      let soloMinutes = 0;
      let focusTimeMinutes = 0;
      let outOfOfficeMinutes = 0;
      const collaborators = new Map<string, { minutes: number; eventCount: number }>();

      for (const record of combined.values()) {
        // All-day events are date banners unless explicitly out-of-office; skip non-OOO all-day events from meeting hours.
        if (record.series.time.kind === "allDay" && record.eventKind !== "outOfOffice") continue;
        const window = { from: instant(from), to: instant(to), viewerZone: zone, limit: 500 };
        let occurrences;
        try { occurrences = expandSeries(time, record.series, window); }
        catch {
          const { recurrence: _r, ...single } = record.series;
          occurrences = expandSeries(time, single, window);
        }
        for (const occ of occurrences) {
          const occExtras = record.occurrences?.find((o) => o.recurrenceId === occ.recurrenceId)?.attendees ?? [];
          if (record.calendar !== myCalendar && !record.attendees.includes(me) && !occExtras.includes(me)) continue;
          const myResponse = (record.responses ?? []).find((r) => r.person === me && r.recurrenceId === occ.recurrenceId)?.response
            ?? (record.responses ?? []).find((r) => r.person === me && r.recurrenceId === undefined)?.response;
          if (myResponse === "declined") continue;
          const startMs = Math.max(from, epochMilliseconds(occ.start));
          const endMs = Math.min(to, epochMilliseconds(occ.end));
          if (endMs <= startMs) continue;
          const minutes = Math.round((endMs - startMs) / 60_000);
          const dayKey = dateOf(time.toLocal(instant(startMs), zone));
          const bucket = dailyMap.get(dayKey);

          const allPeople = new Set([record.createdBy, ...record.attendees, ...occExtras]);
          const others = [...allPeople].filter((id) => id !== me);

          if (record.eventKind === "outOfOffice") {
            outOfOfficeMinutes += minutes;
            if (bucket) bucket.eventCount += 1;
          } else if (record.eventKind === "focusTime") {
            focusTimeMinutes += minutes;
            if (bucket) { bucket.focusMinutes += minutes; bucket.eventCount += 1; }
          } else if (others.length === 0) {
            soloMinutes += minutes;
            if (bucket) bucket.eventCount += 1;
          } else if (others.length === 1) {
            oneOnOneMinutes += minutes;
            if (bucket) { bucket.meetingMinutes += minutes; bucket.eventCount += 1; }
          } else {
            groupMeetingMinutes += minutes;
            if (bucket) { bucket.meetingMinutes += minutes; bucket.eventCount += 1; }
          }

          if (record.eventKind !== "outOfOffice" && record.eventKind !== "focusTime") {
            const hideGuests = record.guestPermissions?.seeList === false && record.calendar !== myCalendar;
            for (const other of others) {
              if (hideGuests && other !== record.createdBy) continue;
              const current = collaborators.get(other) ?? { minutes: 0, eventCount: 0 };
              current.minutes += minutes;
              current.eventCount += 1;
              collaborators.set(other, current);
            }
          }
        }
      }

      // Compute scheduled working minutes across the period's days.
      let workingHoursMinutes = 0;
      for (const date of dailyMap.keys()) {
        if (businessVersion) {
          const status = dayStatus(businessVersion.rules, date);
          for (const span of status.hours) workingHoursMinutes += Math.max(0, parseMinutes(span.end) - parseMinutes(span.start));
        } else {
          const { year, month, day } = { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)) };
          const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
          if (dow >= 1 && dow <= 5) workingHoursMinutes += 8 * 60;
        }
      }

      const totalMeetingMinutes = oneOnOneMinutes + groupMeetingMinutes;
      const totalMeetingHours = round1(totalMeetingMinutes / 60);
      const meetingSharePercent = workingHoursMinutes > 0 ? Math.min(100, round1((totalMeetingMinutes / workingHoursMinutes) * 100)) : 0;

      const daily = [...dailyMap.values()];
      let busiestDay: { date: PlainDate; meetingMinutes: number } | undefined;
      for (const entry of daily) {
        if (entry.meetingMinutes > 0 && (!busiestDay || entry.meetingMinutes > busiestDay.meetingMinutes)) {
          busiestDay = { date: entry.date, meetingMinutes: entry.meetingMinutes };
        }
      }

      const topIds = [...collaborators.entries()]
        .sort((a, b) => b[1].minutes - a[1].minutes || b[1].eventCount - a[1].eventCount || a[0].localeCompare(b[0]))
        .slice(0, 10);
      const peopleMap = memberships && topIds.length > 0
        ? new Map((await memberships.people(context.workspace, topIds.map(([id]) => id))).map((p) => [p.id, p.name]))
        : new Map<string, string>();
      const topCollaborators = topIds.map(([id, stats]) => ({
        id, name: peopleMap.get(id) ?? id, minutes: stats.minutes, eventCount: stats.eventCount,
      }));

      let target: { weeklyHours: number; actualWeeklyHours: number; status: "under" | "at" | "over" } | undefined;
      if (input.targetMeetingHoursPerWeek !== undefined) {
        const weeks = Math.max(1 / 7, (to - from) / (7 * DAY));
        const actualWeeklyHours = round1((totalMeetingMinutes / 60) / weeks);
        const diff = actualWeeklyHours - input.targetMeetingHoursPerWeek;
        target = {
          weeklyHours: input.targetMeetingHoursPerWeek,
          actualWeeklyHours,
          status: Math.abs(diff) <= 0.2 ? "at" : diff > 0 ? "over" : "under",
        };
      }

      return {
        from: instant(from), to: instant(to), timeZone: zone,
        totalMeetingMinutes, totalMeetingHours, workingHoursMinutes, meetingSharePercent,
        breakdown: { oneOnOneMinutes, groupMeetingMinutes, soloMinutes, focusTimeMinutes, outOfOfficeMinutes },
        ...(busiestDay ? { busiestDay } : {}),
        daily,
        topCollaborators,
        ...(target ? { target } : {}),
      };
    },
  };
}
