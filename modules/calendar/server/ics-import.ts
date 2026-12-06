import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { EXPORT_IMPORT_MAX_ICS_BYTES } from "@open-workspace/core/export-import";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { AddressBookDirectoryPort } from "@open-workspace/server-core/address-book";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { parseIcsEvents } from "@open-workspace/server-core/export-import/ics";
import type { CalendarIcsImportInput, CalendarIcsImportResult, CalendarImportPort } from "@open-workspace/server-core/export-import/ports";
import { primaryId, type CalendarAccess } from "./access.ts";
import { calendarEvents } from "./definitions.ts";
import type { CalendarRecord, CalendarRepository, EventRecord } from "./repository.ts";
import { seriesBounds } from "./service.ts";

/*
 * RFC 5545 iCalendar (.ics) import capability (`calendar.ics.import`) and cross-module port
 * (`CALENDAR_IMPORT_PORT`) for BP53 file-based export importers.
 *
 * Unlike `calendar.event.import` (which updates existing UIDs in place), `calendar.ics.import`
 * defaults to idempotent UID deduplication (`skipExisting: true`) so re-importing the same `.ics`
 * archive never doubles or clobbers existing events, enforces strict size/event bounds, and resolves
 * workspace member ATTENDEE emails while preserving external attendees verbatim.
 */

export const calendarIcsImportDefinition: CapabilityDefinition = {
  version: 1,
  module: "calendar",
  execution: "inline",
  openWorld: false,
  channels: ["http", "mcp", "cli", "automation"],
  kind: "command",
  effect: "write",
  idempotent: true,
  requires: { scopes: ["write"] },
  id: "calendar.ics.import",
  acts: [{ act: "import", resource: "calendar.calendar", target: "calendar", reaches: ["people"] }],
  description: "Imports RFC 5545 iCalendar (.ics) VEVENT records into a calendar the caller may write to. Unfolds folded lines, parses SUMMARY, DESCRIPTION, LOCATION, DTSTART/DTEND (UTC, floating, TZID, VALUE=DATE all-day), RRULE, ATTENDEE, and UID. Enforces bounded size and event count (max 5,000 events) and skips already-imported UIDs by default for idempotent re-import.",
  input: {
    type: "object",
    additionalProperties: false,
    required: ["ics"],
    properties: {
      calendar: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        description: "Target calendar id. Omit to import into the caller's primary calendar.",
      },
      ics: {
        type: "string",
        minLength: 1,
        maxLength: EXPORT_IMPORT_MAX_ICS_BYTES,
        description: "Raw RFC 5545 iCalendar (.ics) text content.",
      },
      skipExisting: {
        type: "boolean",
        description: "When true (default), skips events whose UID already exists in the target calendar instead of overwriting them.",
      },
    },
  },
  output: {
    type: "object",
    additionalProperties: false,
    required: ["calendarId", "total", "imported", "skipped", "createdIds", "skippedUids", "warnings"],
    properties: {
      calendarId: { type: "string", description: "Target calendar id events were imported into." },
      total: { type: "integer", minimum: 0, description: "Total parsed VEVENT series in the .ics file." },
      imported: { type: "integer", minimum: 0, description: "Number of new events created." },
      skipped: { type: "integer", minimum: 0, description: "Number of duplicate UIDs skipped." },
      createdIds: { type: "array", items: { type: "string" }, description: "Ids of newly created calendar events." },
      skippedUids: { type: "array", items: { type: "string" }, description: "UIDs skipped because they already exist in the target calendar." },
      warnings: { type: "array", items: { type: "string" }, description: "Non-fatal parse or timezone notes." },
    },
  },
};

export interface IcsImportDeps {
  repository: CalendarRepository;
  access: CalendarAccess;
  events: Events;
  time: ITimeService;
  addressBookDirectory?: () => AddressBookDirectoryPort | undefined;
}

async function importIntoCalendar(
  deps: IcsImportDeps,
  calendar: CalendarRecord,
  input: CalendarIcsImportInput,
  context: ExecutionContext,
): Promise<CalendarIcsImportResult> {
  const { repository, events, time } = deps;
  const now = () => epochMilliseconds(time.now());
  const skipExisting = input.skipExisting !== false;

  const parsed = parseIcsEvents(input.ics, time);
  const allEmails = [...new Set(parsed.events.flatMap((entry) => entry.attendees.map((a) => a.email)))];
  let membersByEmail = new Map<string, { userId: string }>();
  if (allEmails.length > 0) {
    const dir = deps.addressBookDirectory?.();
    if (dir) {
      membersByEmail = await dir.membersByEmail(context, allEmails).catch(() => new Map());
    }
  }

  const createdIds: string[] = [];
  const skippedUids: string[] = [];

  await repository.atomically(async (store) => {
    let targetCalendar = calendar;
    if (targetCalendar.version === 0) {
      const at = now();
      targetCalendar = { ...targetCalendar, version: 1, createdAt: at, updatedAt: at };
      await store.putCalendar(targetCalendar);
    }

    for (const entry of parsed.events) {
      const known = await store.eventByUid(context.workspace, targetCalendar.id, entry.series.uid);
      if (known && skipExisting) {
        skippedUids.push(entry.series.uid);
        continue;
      }

      const resolvedAttendeeIds = [...new Set(
        entry.attendees
          .map((att) => membersByEmail.get(att.email)?.userId)
          .filter((uid): uid is string => Boolean(uid)),
      )];

      const at = now();
      const baseFields = {
        series: entry.series,
        title: entry.title,
        busy: entry.busy,
        visibility: entry.visibility,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.location ? { location: entry.location } : {}),
        source: {
          ...(entry.sourceTimeZone ? { timeZone: entry.sourceTimeZone } : {}),
          ...(entry.kept ? { kept: entry.kept } : {}),
          ...(entry.keptComponents ? { keptComponents: entry.keptComponents } : {}),
        },
        ...seriesBounds(entry.series),
      };

      if (known) {
        const { description: _d, location: _l, ...rest } = known;
        const next: EventRecord = {
          ...rest,
          ...baseFields,
          version: known.version + 1,
          updatedAt: at,
        };
        await store.putEvent(next);
        createdIds.push(next.id);
        await events.publish(context, calendarEvents.eventUpdated.type, {
          calendar: next.calendar,
          event: next.id,
          version: next.version,
          scope: "all",
          imported: true,
        }, { subject: next.id });
      } else {
        const record: EventRecord = {
          id: randomUUID(),
          workspace: context.workspace,
          calendar: targetCalendar.id,
          attendees: resolvedAttendeeIds,
          attachments: [],
          ...baseFields,
          version: 1,
          createdBy: context.actor.id,
          createdAt: at,
          updatedAt: at,
        };
        await store.putEvent(record);
        createdIds.push(record.id);
        await events.publish(context, calendarEvents.eventCreated.type, {
          calendar: record.calendar,
          event: record.id,
          version: 1,
          imported: true,
        }, { subject: record.id });
      }
    }
  });

  return {
    calendarId: calendar.id,
    total: parsed.events.length,
    imported: createdIds.length,
    skipped: skippedUids.length,
    createdIds,
    skippedUids,
    warnings: parsed.warnings,
  };
}

export function calendarIcsImportCapability(deps: IcsImportDeps): Capability {
  return {
    definition: calendarIcsImportDefinition,
    async run(rawInput, context): Promise<CalendarIcsImportResult> {
      const input = rawInput as { calendar?: string; ics: string; skipExisting?: boolean };
      const { calendar } = await deps.access.require(context, input.calendar ?? primaryId(context.actor.id), "write");
      return importIntoCalendar(deps, calendar, {
        ics: input.ics,
        calendarId: calendar.id,
        skipExisting: input.skipExisting,
      }, context);
    },
  };
}

export function createCalendarImportPort(deps: IcsImportDeps): CalendarImportPort {
  return {
    async importIcs(workspace, targetUserId, input, actorContext) {
      const targetCalendarId = input.calendarId ?? primaryId(targetUserId);
      const calendar = await deps.access.calendar(workspace, targetCalendarId);
      if (!calendar) {
        throw new WorkspaceError("not_found", `Target calendar "${targetCalendarId}" was not found.`);
      }
      if (calendar.owner !== targetUserId) {
        throw new WorkspaceError("forbidden", "Cannot import events into a calendar not owned by the target member.");
      }
      const isSelf = actorContext.actor.id === targetUserId;
      const targetContext: ExecutionContext = {
        ...actorContext,
        workspace,
        ...(isSelf
          ? { actor: actorContext.actor }
          : {
            role: "member",
            scopes: actorContext.scopes.filter((scope) => scope !== "admin"),
            actor: { id: targetUserId, name: calendar.name || targetUserId, kind: "person" },
          }),
      };
      return importIntoCalendar(deps, calendar, input, targetContext);
    },
  };
}
