import { randomUUID } from "node:crypto";
import {
  attachmentSchema, calendarColors, calendarEventSchema, calendarShareSchema, calendarSummarySchema, freeBusySchema, organizationAccessLevels, recurrenceSchema, sharedAccessLevels,
  type CalendarSummary, type EditScope, type OrganizationAccess, type Response, type SharedAccess,
} from "@open-workspace/calendar-contracts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  dstPolicySchema, instantSchema, localDateTimeSchema, plainDateSchema, timeZoneSchema, type DstPolicy,
} from "@open-workspace/core/localization";
import { administers } from "@open-workspace/core/organization";
import {
  businessCalendarSchema, deadlineEffectSchema, localTimeResolutionSchema, timeEnvironmentSchema, workingDayDeadlineSchema,
  type BusinessCalendar, type WorkingDayDeadline,
} from "@open-workspace/core/time";
import { addWorkingDays, businessCalendarProblems, deadlineEffects } from "@open-workspace/intl/business";
import { time } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { CalendarAccess } from "./access.ts";
import type { CalendarRepository } from "./repository.ts";
import type { CalendarService, EventInput } from "./service.ts";
import { rulesVersion } from "./times.ts";

/*
 * The calendar's capabilities (L1, COM-07; AGF-001): every action of the page is one, served over HTTP, MCP, the
 * command line and flows, under the same checks. Administration of business calendars and of the zone rules goes to
 * Admin and the command line, and to MCP where an organization opens it (decision 0024).
 */

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const everywhere = { channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...base, ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, ...everywhere, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
const admin = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;

const none: JsonSchema & { type: "object" } = { type: "object", additionalProperties: false, properties: {} };
const id = { type: "string", minLength: 1, maxLength: 200 };
const scopeSchema = { type: "string", enum: ["this", "following", "all"], description: "For an occurrence of a series: this one (the default), this and the following ones, or all of them." };
const dateOrLocal = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2})?)?$" };
const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: `A color as #rrggbb; Google Calendar's are ${calendarColors.map(([, value]) => value).join(", ")}.` };
const eventFields = {
  title: { type: "string", maxLength: 1024 },
  description: { type: "string", maxLength: 8192 },
  location: { type: "string", maxLength: 1024 },
  allDay: { type: "boolean", description: "An all-day event has dates, never times. Taken from the start's form when left out." },
  start: { ...dateOrLocal, description: "A date (2026-11-20) for an all-day event, else a local date and time (2026-11-20T09:00) in timeZone." },
  end: { ...dateOrLocal, description: "For an all-day event the day after its last day; else a local date and time. Left out: the default length." },
  timeZone: { ...timeZoneSchema, description: "The zone of the start and end; the caller's own when left out. Each guest sees the event in their own." },
  recurrence: { ...recurrenceSchema, description: "How it repeats, on its local time: an RRULE such as FREQ=WEEKLY;BYDAY=FR, with starts taken out or added." },
  attendees: { type: "array", maxItems: 200, items: { type: "string" }, description: "The guests, by the ids organization.member.list gives. Inviting gives no access to an attached file." },
  attachments: { type: "array", maxItems: 25, items: attachmentSchema, description: "Drive files to name in the event. Each guest opens one with their own access only." },
  transparency: { type: "string", enum: ["busy", "free"], description: "Whether it makes its guests busy. Timed events are busy and all-day ones free unless said." },
  visibility: { type: "string", enum: ["default", "public", "private"], description: "private: those who may only read the calendar see that the time is taken, nothing more." },
  dst: { ...dstPolicySchema, description: "What a local time the clocks skip or pass twice stands for. Without it such a start is refused, naming the choices." },
};
const eventOut = calendarEventSchema;
const events = { type: "array", items: calendarEventSchema };

function capability<Input>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability {
  return { definition, run: run as Capability["run"] };
}

export function calendarCapabilities(service: CalendarService, repository: CalendarRepository, access: CalendarAccess,
  settings: (context: ExecutionContext) => Promise<{ organizationAccess: OrganizationAccess; defaultEventMinutes: number }>,
  publish: (context: ExecutionContext, type: string, data: Record<string, unknown>, subject?: string) => Promise<void>): Capability[] {
  const one = async (context: ExecutionContext, calendar: string): Promise<CalendarSummary> => (await service.summaries(context, [await service.calendarOf(context, calendar)]))[0]
    ?? (() => { throw new WorkspaceError("not_found", "There is no such calendar, or it has not been shared with you."); })();
  const member = (context: ExecutionContext) => {
    if (!context.role || context.role === "guest") throw new WorkspaceError("forbidden", "The organization's business calendars are for its members.");
  };
  const businessOf = async (context: ExecutionContext, calendarId: string, version?: number) => {
    const found = await repository.businessCalendar(context.workspace, calendarId, version);
    if (!found) throw new WorkspaceError("not_found", version ? `The business calendar ${calendarId} has no version ${version}.` : `There is no business calendar ${calendarId}.`);
    return found;
  };

  return [
    capability<Record<string, never>>({
      ...query, id: "calendar.calendar.list",
      description: "The calendars in the caller's list: their own first calendar, made for them when they first ask, their other calendars, those they added and those shared with them; each with what the caller may do (freeBusy, details, edit, manage, owner), its zone and whether it is shown.",
      input: none, output: { type: "array", items: calendarSummarySchema },
    }, async (_input, context) => service.summaries(context, (await service.myCalendars(context)).calendars)),
    capability<{ name: string; description?: string; color?: string; timeZone?: string }>({
      ...command, id: "calendar.calendar.create", idempotent: false,
      description: "Makes another calendar of the caller's, beside their first one, in their time zone unless another is given. Its zone is fixed when it is made and changed only by calendar.calendar.update.",
      input: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 2000 }, color, timeZone: timeZoneSchema } },
      output: calendarSummarySchema,
    }, async (input, context) => {
      const made = {
        id: randomUUID(), workspace: context.workspace, owner: { id: context.actor.id, name: context.actor.name }, name: input.name.trim(),
        ...(input.description ? { description: input.description } : {}), color: input.color ?? "#33b679",
        timeZone: time.zone(input.timeZone ?? context.localization?.timeZone ?? "UTC"), primary: false,
        organizationAccess: (await settings(context)).organizationAccess, version: 1, createdAt: service.now(),
      };
      if (!made.name) throw new WorkspaceError("invalid_input", "A calendar has a name.");
      await service.primaryOf(context, made.owner);
      await repository.atomically(async (store) => {
        await store.putCalendar(made);
        await store.putListEntry({ workspace: context.workspace, user: context.actor.id, calendar: made.id, shown: true, addedAt: service.now() });
        await publish(context, "calendar.calendar.created", { calendar: made.id, owner: context.actor.id, primary: false }, made.id);
      });
      return one(context, made.id);
    }),
    capability<{ id: string; expectedVersion?: number; name?: string; description?: string; color?: string; timeZone?: string; organizationAccess?: OrganizationAccess }>({
      ...command, id: "calendar.calendar.update", idempotent: true,
      description: "Changes a calendar the caller manages: its name, description, color, time zone, or what the organization's members see of it (none, freeBusy or details). A first calendar keeps the person's name unless renamed. Ids come from calendar.calendar.list.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id, expectedVersion: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 2000 }, color, timeZone: timeZoneSchema,
          organizationAccess: { type: "string", enum: [...organizationAccessLevels], description: "What every member of the organization sees unless shared more: none, freeBusy or details." },
        },
      },
      output: calendarSummarySchema,
    }, async (input, context) => {
      const calendar = await service.calendarOf(context, input.id);
      await access.require(context, calendar, "manage");
      if (input.expectedVersion !== undefined && input.expectedVersion !== calendar.version) throw new WorkspaceError("conflict", "Someone changed this calendar after you opened it.");
      const next = {
        ...calendar, ...(input.name !== undefined ? { name: input.name.trim() } : {}), ...(input.color ? { color: input.color } : {}),
        ...(input.timeZone ? { timeZone: time.zone(input.timeZone) } : {}), ...(input.organizationAccess ? { organizationAccess: input.organizationAccess } : {}), version: calendar.version + 1,
      };
      if (input.description !== undefined) { if (input.description) next.description = input.description; else delete next.description; }
      await repository.atomically(async (store) => {
        if (!await store.putCalendar(next, calendar.version)) throw new WorkspaceError("conflict", "Someone changed this calendar after you opened it.");
        await publish(context, "calendar.calendar.updated", { calendar: calendar.id, fields: Object.keys(input).filter((key) => key !== "id" && key !== "expectedVersion") }, calendar.id);
      });
      return one(context, calendar.id);
    }),
    capability<{ id: string }>({
      ...command, id: "calendar.calendar.delete", idempotent: true, effect: "destructive",
      description: "Deletes a calendar the caller owns, with every event in it, for good, and takes it out of everyone's list. A person's first calendar cannot be deleted; delete its events instead.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    }, async ({ id: calendarId }, context) => {
      const calendar = await service.calendarOf(context, calendarId);
      await access.require(context, calendar, "owner");
      if (calendar.primary) throw new WorkspaceError("forbidden", "A person's first calendar cannot be deleted.");
      await repository.atomically(async (store) => {
        await store.removeCalendar(context.workspace, calendar.id);
        await publish(context, "calendar.calendar.deleted", { calendar: calendar.id }, calendar.id);
      });
      await access.forget(context.workspace, calendar.id);
      return { id: calendar.id };
    }),
    capability<{ id: string }>({
      ...query, id: "calendar.calendar.access",
      description: "Who a calendar the caller manages is shared with, beside its owner and the organization: each person or group with their access, freeBusy, details, edit or manage.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: { type: "array", items: calendarShareSchema },
    }, async ({ id: calendarId }, context) => access.shares(context, await service.calendarOf(context, calendarId))),
    capability<{ id: string; subject: { kind: "user" | "group"; id: string }; access: SharedAccess | "none" }>({
      ...command, id: "calendar.calendar.share", idempotent: true,
      description: "Shares a calendar the caller manages with a member or a group of the organization: freeBusy (when it is busy, nothing more), details, edit (make changes to events) or manage (also share it); none takes access away. Answers the calendar's access list.",
      input: {
        type: "object", required: ["id", "subject", "access"], additionalProperties: false,
        properties: {
          id, subject: { type: "object", required: ["kind", "id"], additionalProperties: false, properties: { kind: { type: "string", enum: ["user", "group"] }, id: { type: "string" } } },
          access: { type: "string", enum: [...sharedAccessLevels, "none"] },
        },
      },
      output: { type: "array", items: calendarShareSchema },
    }, async (input, context) => {
      const calendar = await service.calendarOf(context, input.id);
      const shares = await access.share(context, calendar, input.subject, input.access);
      await repository.atomically(async () => {
        await publish(context, "calendar.calendar.shared", { calendar: calendar.id, subject: input.subject, access: input.access }, calendar.id);
      });
      return shares;
    }),
    capability<{ calendar?: string; person?: string }>({
      ...command, id: "calendar.list.add", idempotent: true,
      description: "Adds a calendar to the caller's list, shown under Other calendars: by its id, or a colleague's first calendar by the person's id from organization.member.list. Their calendar shows what the caller may see of it, perhaps only when they are busy.",
      input: { type: "object", additionalProperties: false, properties: { calendar: id, person: id } }, output: calendarSummarySchema,
    }, async (input, context) => {
      if (Boolean(input.calendar) === Boolean(input.person)) throw new WorkspaceError("invalid_input", "Name a calendar or a person, one of the two.");
      const calendar = input.calendar ? await service.calendarOf(context, input.calendar) : await service.primaryOf(context, (await service.people(context, [input.person!]))[0]);
      await access.require(context, calendar, "freeBusy");
      const there = (await repository.list(context.workspace, context.actor.id)).find((entry) => entry.calendar === calendar.id);
      if (!there) await repository.putListEntry({ workspace: context.workspace, user: context.actor.id, calendar: calendar.id, shown: true, addedAt: service.now() });
      return one(context, calendar.id);
    }),
    capability<{ calendar: string; shown?: boolean; color?: string }>({
      ...command, id: "calendar.list.update", idempotent: true,
      description: "Shows or hides a calendar in the caller's own grid, or gives it the caller's own color. Changes nothing for anyone else. Ids come from calendar.calendar.list.",
      input: { type: "object", required: ["calendar"], additionalProperties: false, properties: { calendar: id, shown: { type: "boolean" }, color } }, output: calendarSummarySchema,
    }, async (input, context) => {
      const calendar = await service.calendarOf(context, input.calendar);
      await access.require(context, calendar, "freeBusy");
      const there = (await repository.list(context.workspace, context.actor.id)).find((entry) => entry.calendar === calendar.id);
      await repository.putListEntry({
        workspace: context.workspace, user: context.actor.id, calendar: calendar.id, shown: input.shown ?? there?.shown ?? true,
        ...(input.color ?? there?.color ? { color: input.color ?? there!.color } : {}), addedAt: there?.addedAt ?? service.now(),
      });
      return one(context, calendar.id);
    }),
    capability<{ calendar: string }>({
      ...command, id: "calendar.list.remove", idempotent: true,
      description: "Takes a calendar out of the caller's list. Their own calendars stay theirs and a calendar shared with them comes back while it is; nothing changes for its owner.",
      input: { type: "object", required: ["calendar"], additionalProperties: false, properties: { calendar: id } }, output: { type: "object", required: ["calendar"], properties: { calendar: { type: "string" } } },
    }, async (input, context) => {
      await repository.removeListEntry(context.workspace, context.actor.id, input.calendar);
      return { calendar: input.calendar };
    }),

    capability<{ calendars?: string[]; from: string; to: string; timeZone?: string; query?: string }>({
      ...query, id: "calendar.event.list",
      description: "The events between two instants, repeating ones as their occurrences, of the caller's shown calendars or those named, with the invitations they have in their first calendar. A calendar the caller may only see as busy is refused: ask calendar.freebusy.query. Times keep their types: dates for all-day events, local times in their zone with their instants otherwise.",
      input: {
        type: "object", required: ["from", "to"], additionalProperties: false,
        properties: {
          calendars: { type: "array", items: { type: "string" }, maxItems: 100 }, from: instantSchema, to: { ...instantSchema, description: "The end of the window, not included; at most 400 days after from." },
          timeZone: { ...timeZoneSchema, description: "The zone whose dates all-day events are matched against; the caller's own when left out." },
          query: { type: "string", maxLength: 200, description: "Only events whose title, description or place holds these words." },
        },
      },
      output: events,
    }, (input, context) => service.listEvents(context, input)),
    capability<{ id: string }>({
      ...query, id: "calendar.event.get",
      description: "One event, or one occurrence of a series by the id calendar.event.list gives it, with its times, recurrence, guests and their answers, and what the caller may do with it. For guests and those who may see the calendar's details.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: eventOut,
    }, async ({ id: eventId }, context) => {
      const { event, level } = await service.found(context, eventId);
      return service.wire(event, level, context.actor.id);
    }),
    capability<EventInput>({
      ...command, id: "calendar.event.create", idempotent: false,
      description: "Makes an event in a calendar the caller may change, their first one unless named: all day by dates, or from a local start to an end in a time zone, repeating by an RRULE if given, with guests from the organization. A start the clocks skip or pass twice is refused unless dst says which is meant.",
      input: { type: "object", required: ["start"], additionalProperties: false, properties: { calendar: id, ...eventFields, color } },
      output: eventOut,
    }, (input, context) => service.createEvent(context, input)),
    capability<EventInput & { id: string; scope?: EditScope; expectedVersion?: number }>({
      ...command, id: "calendar.event.update", idempotent: true,
      description: "Changes an event in a calendar the caller may change. For an occurrence of a series, scope says whether this one, this and the following, or all of them change. expectedVersion, from calendar.event.get, refuses a change made after it was read.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: { id, scope: scopeSchema, expectedVersion: { type: "integer", minimum: 1 }, ...eventFields, recurrence: { anyOf: [recurrenceSchema, { type: "null" }], description: "How it repeats; null to stop repeating." }, color: { anyOf: [color, { type: "null" }] } },
      },
      output: eventOut,
    }, (input, context) => service.updateEvent(context, input)),
    capability<{ id: string; scope?: EditScope }>({
      ...command, id: "calendar.event.delete", idempotent: true, effect: "destructive",
      description: "Deletes an event from a calendar the caller may change, for good. For an occurrence of a series, scope says whether this one, this and the following, or all of them go.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id, scope: scopeSchema } },
      output: { type: "object", required: ["id", "scope"], properties: { id: { type: "string" }, scope: { type: "string" } } },
    }, (input, context) => service.deleteEvent(context, input)),
    capability<{ id: string; response: Response; scope?: EditScope }>({
      ...command, id: "calendar.event.respond", idempotent: true,
      description: "Answers an invitation as its guest: accepted, declined or tentative, for one occurrence of a series or, with scope all, for all of them. A declined event does not make the guest busy.",
      input: { type: "object", required: ["id", "response"], additionalProperties: false, properties: { id, response: { type: "string", enum: ["accepted", "declined", "tentative"] }, scope: { type: "string", enum: ["this", "all"] } } },
      output: eventOut,
    }, (input, context) => service.respond(context, input)),
    capability<{ calendar?: string; ics: string }>({
      ...command, id: "calendar.event.import", idempotent: true,
      description: "Imports iCalendar (RFC 5545) into a calendar the caller may change, their first one unless named: zones, all-day dates, rules, removed starts and changed occurrences are kept; what has no place here is listed by event, never dropped silently. Importing the same events again changes them and adds nothing.",
      input: { type: "object", required: ["ics"], additionalProperties: false, properties: { calendar: id, ics: { type: "string", maxLength: 5_000_000, description: "The text of a .ics file." } } },
      output: {
        type: "object", required: ["created", "updated", "lost", "skipped"],
        properties: {
          created: { type: "array", items: { type: "string" } }, updated: { type: "array", items: { type: "string" } },
          lost: { type: "array", items: { type: "object", required: ["uid", "lost"], properties: { uid: { type: "string" }, lost: { type: "array", items: { type: "string" } } } }, description: "What of each event could not be kept, by property." },
          skipped: { type: "array", items: { type: "object", required: ["reason"], properties: { uid: { type: "string" }, reason: { type: "string" } } } },
        },
      },
    }, (input, context) => service.importIcs(context, input)),
    capability<{ calendar?: string }>({
      ...query, id: "calendar.event.export",
      description: "A calendar the caller may read as iCalendar text (RFC 5545), their first one unless named: each event with its zone by IANA id, all-day ones as dates, series with their rules and changed occurrences. Private events go only to those who may change the calendar.",
      input: { type: "object", additionalProperties: false, properties: { calendar: id } },
      output: { type: "object", required: ["name", "ics"], properties: { name: { type: "string" }, ics: { type: "string" } } },
    }, (input, context) => service.exportIcs(context, input)),
    capability<{ people: string[]; from: string; to: string }>({
      ...query, id: "calendar.freebusy.query",
      description: "When members of the organization are busy between two instants: for each person, the busy spans of their first calendar and the invitations they have not declined, without titles, places or guests. Someone whose calendar the caller may not see at all comes back with visible false.",
      input: {
        type: "object", required: ["people", "from", "to"], additionalProperties: false,
        properties: { people: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" }, description: "Ids from organization.member.list." }, from: instantSchema, to: instantSchema },
      },
      output: { type: "array", items: freeBusySchema },
    }, (input, context) => service.freeBusy(context, input)),

    capability<{ local: string; timeZone: string; dst?: DstPolicy }>({
      ...query, id: "calendar.time.resolve",
      description: "What a local date and time is in a time zone: exact, skipped by the clocks or repeated, with every instant it can mean and, given a dst policy, the one that policy chooses. Ask it before calendar.event.create when a start may fall on a change of daylight saving time.",
      input: { type: "object", required: ["local", "timeZone"], additionalProperties: false, properties: { local: localDateTimeSchema, timeZone: timeZoneSchema, dst: dstPolicySchema } },
      output: localTimeResolutionSchema,
    }, (input) => time.resolve(input.local, input.timeZone, input.dst)),
    capability<Record<string, never>>({
      ...query, id: "calendar.zone.list",
      description: "The time zones this server works in, by IANA id, with what its runtime can do with time: the implementation of Temporal it runs and the version of its time zone rules that stored instants are worked out with.",
      input: none,
      output: { type: "object", required: ["zones", "environment", "rules"], properties: { zones: { type: "array", items: { type: "string" } }, environment: timeEnvironmentSchema, rules: { type: "string" } } },
    }, () => ({ zones: time.zones(), environment: time.environment(), rules: rulesVersion() })),
    capability<Record<string, never>>({
      ...query, id: "calendar.settings.get",
      description: "The calendar's settings in effect for the caller: how long a new event lasts by default, what members see of a new calendar, the caller's time zone, and the version of the time zone rules in use.",
      input: none,
      output: { type: "object", required: ["defaultEventMinutes", "organizationAccess", "timeZone", "rules"], properties: { defaultEventMinutes: { type: "integer" }, organizationAccess: { type: "string" }, timeZone: { type: "string" }, rules: { type: "string" } } },
    }, async (_input, context) => ({ ...await settings(context), timeZone: context.localization?.timeZone ?? "UTC", rules: rulesVersion() })),
    capability<Record<string, never>>({
      ...command, ...admin, id: "calendar.zonerules.apply", idempotent: true,
      description: "Works out the instants of the organization's future timed events again on the time zone rules this server runs now: past instants stay, future ones move with the rules, and calendar.zonerules.applied lists those that moved. The server also does it when it starts.",
      input: none,
      output: {
        type: "object", required: ["rules", "changed"],
        properties: { rules: { type: "string" }, changed: { type: "array", items: { type: "object", required: ["event"], properties: { event: { type: "string" }, before: { type: "string" }, after: { type: "string" } } } } },
      },
    }, async (_input, context) => {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's administrators apply new time zone rules.");
      return service.applyZoneRules(context);
    }),

    capability<Record<string, never>>({
      ...query, id: "calendar.business.list",
      description: "The organization's business calendars at their latest versions: the working days of the week, working hours, holidays and shifted working days, each with its source and version. For its members.",
      input: none, output: { type: "array", items: businessCalendarSchema },
    }, async (_input, context) => { member(context); return repository.businessCalendars(context.workspace); }),
    capability<{ id: string; version?: number }>({
      ...query, id: "calendar.business.get",
      description: "One business calendar of the organization, at a given version or its latest. Old versions stay, so a deadline worked out on one can be explained. Ids come from calendar.business.list.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id, version: { type: "integer", minimum: 1 } } }, output: businessCalendarSchema,
    }, async (input, context) => { member(context); return businessOf(context, input.id, input.version); }),
    capability<Omit<BusinessCalendar, "version" | "changedAt" | "changedBy"> & { expectedVersion: number }>({
      ...command, ...admin, id: "calendar.business.save", idempotent: true,
      description: "Keeps a new version of one of the organization's business calendars, or its first: working days of the week, working hours, holidays and shifted working days. expectedVersion is the version it was read at, 0 for a new one; an older one is refused. Results worked out on older versions are not rewritten.",
      input: {
        type: "object", required: ["id", "name", "timeZone", "weekdays", "hours", "holidays", "workdays", "source", "expectedVersion"], additionalProperties: false,
        properties: {
          ...Object.fromEntries(Object.entries(businessCalendarSchema.properties as Record<string, JsonSchema>).filter(([key]) => !["version", "changedAt", "changedBy"].includes(key))),
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$", description: "A short id of letters, digits and dashes." },
          expectedVersion: { type: "integer", minimum: 0 },
        },
      },
      output: businessCalendarSchema,
    }, async (input, context) => {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's administrators change its business calendars.");
      const { expectedVersion, ...rest } = input;
      const calendar: BusinessCalendar = { ...rest, timeZone: time.zone(rest.timeZone), version: expectedVersion + 1, changedAt: time.fromEpochMilliseconds(service.now()), changedBy: context.actor.id };
      const problems = businessCalendarProblems(calendar);
      if (problems.length) throw new WorkspaceError("invalid_input", problems.join(" "));
      await repository.atomically(async (store) => {
        if (!await store.putBusinessCalendar(context.workspace, calendar)) throw new WorkspaceError("conflict", "Someone changed this business calendar after you read it. Read it again.");
        await publish(context, "calendar.business.updated", { calendar: calendar.id, version: calendar.version });
      });
      return calendar;
    }),
    capability<{ from: string; days: number; calendar: string; version?: number }>({
      ...query, id: "calendar.workday.add",
      description: "The date some working days after another (before it when negative) on one of the organization's business calendars, at its latest version or the one given; the answer names the version it used. The start day itself is not counted.",
      input: {
        type: "object", required: ["from", "days", "calendar"], additionalProperties: false,
        properties: { from: plainDateSchema, days: { type: "integer", minimum: -3660, maximum: 3660 }, calendar: id, version: { type: "integer", minimum: 1 } },
      },
      output: workingDayDeadlineSchema,
    }, async (input, context) => { member(context); return addWorkingDays(await businessOf(context, input.calendar, input.version), time.plainDate(input.from), input.days); }),
    capability<{ calendar: string; version?: number; deadlines: WorkingDayDeadline[] }>({
      ...query, id: "calendar.workday.effects",
      description: "What a version of a business calendar, its latest unless given, would make of deadlines worked out on another: each with its recalculation and whether its date changes. It changes nothing; whoever keeps the deadlines decides.",
      input: {
        type: "object", required: ["calendar", "deadlines"], additionalProperties: false,
        properties: { calendar: id, version: { type: "integer", minimum: 1 }, deadlines: { type: "array", maxItems: 1000, items: workingDayDeadlineSchema } },
      },
      output: { type: "array", items: deadlineEffectSchema },
    }, async (input, context) => { member(context); return deadlineEffects(await businessOf(context, input.calendar, input.version), input.deadlines); }),
  ];
}
