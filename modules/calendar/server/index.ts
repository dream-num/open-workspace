import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  dstPolicySchema, instantSchema, localDateTimeSchema, plainDateSchema, timeZoneSchema, type DstPolicy, type Instant, type LocalDateTime, type PlainDate, type TimeZoneId,
} from "@open-workspace/core/localization";
import { MEETING_CODE } from "@open-workspace/core/meeting-code";
import { administers } from "@open-workspace/core/organization";
import {
  addWorkingDays, businessCalendarRefSchema, businessCalendarRulesSchema, calendarChanges, checkedRules, dayStatus, type BusinessCalendarRules,
} from "@open-workspace/intl/business";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { addDays, createTimeService, dateOf, epochMilliseconds, explainResolution, instant, localDateTime, parseLocalDateTime, parsePlainDate, plainDate, type ITimeService } from "@open-workspace/intl/time";
import { googleCallback } from "./google-oauth.ts";
import { CAPABILITIES, contextFor, type Capability } from "@open-workspace/server-core/capabilities";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PROJECT_IDENTITY_PORT } from "@open-workspace/server-core/projects";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { BUSY_TIME, type BusySource, type BusyTime } from "@open-workspace/server-core/busy";
import { ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY } from "@open-workspace/server-core/address-book";
import { AGENT_DELEGATIONS } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { APPOINTMENT_MEETINGS, CALL_EVENTS, MEET_ATTENDEE_SYNC } from "@open-workspace/server-core/calls";
import { BITEMPORAL_KNOWLEDGE_PORT, PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { schedulingUse } from "./scheduling.ts";
import { IDENTITY, LOCAL_USER } from "@open-workspace/server-core/identity";
import { ACCOUNT_ADDRESSES, MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { TIME } from "@open-workspace/server-core/time";
import { TASKS } from "@open-workspace/server-core/tasks";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { CALENDAR_IMPORT_PORT } from "@open-workspace/server-core/export-import/ports";
import { CALENDAR_OOO_PORT } from "@open-workspace/server-core/approvals";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { calendarIcsImportCapability, createCalendarImportPort } from "./ics-import.ts";
import { calendarResourceLinkResolver, calendarResourceLinks } from "./resource-links.ts";
import { calendarKnowledge } from "./knowledge.ts";
import { eventReminders } from "./reminders.ts";
import { calendarAccess, EVENT } from "./access.ts";
import { appointmentCapabilities, scheduleChanged } from "./booking-schedules.ts";
import { visitorBookingCapabilities } from "./visitor-booking.ts";
import { publicBookings, publicBookingRoutes } from "./public-booking.ts";
import { originEvents } from "./attachments.ts";
import { calendarEvents } from "./definitions.ts";
import { CALENDAR_PROVIDERS_PRIVILEGE, coexistenceEvents, createCalendarCoexistence } from "./coexistence.ts";
import { memoryCalendarCoexistence } from "./coexistence-memory.ts";
import { CALENDAR_COEXISTENCE_REPOSITORY } from "./coexistence-repository.ts";
import { insightsCapability } from "./insights.ts";
import { createInvitations, invitationTexts } from "./invitations.ts";
import { mailEventCapabilities, mailEventEvents } from "./mail-events.ts";
import { resourceCapabilities, resourceEvents } from "./resources.ts";
import { eventCapabilities } from "./service.ts";
import { workLocationCapabilities, workLocationEvents } from "./work-locations.ts";
import { DEFAULT_MEETING_REMINDER_MINUTES } from "@open-workspace/core/space-meeting";
import { translateSettings, type ConfigScope } from "@open-workspace/core/configuration";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { CALENDAR_REPOSITORY, type BusinessCalendarRecord, type BusinessCalendarVersion, type CalendarOwner, type CalendarRepository } from "./repository.ts";

/*
 * Calendar on the server. G4 gave it time for programs and business calendars, here; L1 the calendar itself on the
 * workspace's own store, in service.ts, with who may see what in access.ts:
 *
 * - Time for programs (GLB-012, GLB-027, GLB-030): which time zones this server knows and which release of the
 *   database they are, and what a local date and time is in a zone, with the reason and the choices when the clocks
 *   skip it or show it twice. The five kinds of time go in and come out as their own types.
 * - Business calendars (GLB-033): the organization's working days, hours, holidays with their source, and its own
 *   exceptions, kept with versions. A version is never changed; a date worked out in working days names the version
 *   it was worked out with, and a later version says what it would move before anyone moves it.
 */

/** A business calendar at one of its versions, as it is shown. */
export interface BusinessCalendar {
  id: string;
  name: string;
  owner: CalendarOwner;
  /** The version these rules are. */
  version: number;
  /** The calendar's newest version, which may be later than the one shown. */
  latestVersion: number;
  /** What it is for: an organization's calendar for schedules and working-day deadlines, a person's or a resource's for their availability. */
  appliesTo: ("schedules" | "deadlines" | "availability")[];
  rules: BusinessCalendarRules;
  savedAt: Instant;
  savedBy: { id: string; name: string };
  note?: string;
}

const id = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$", description: "The calendar's id, such as company." };
const versionNumber = { type: "integer", minimum: 1 };
const owner: JsonSchema = {
  type: "object", additionalProperties: false, required: ["kind"], description: "Whose working time it says: the organization's, one person's, or a resource's such as a room's.",
  properties: { kind: { type: "string", enum: ["organization", "person", "resource"] }, id: { type: "string", minLength: 1, maxLength: 128, description: "The person's or the resource's id." } },
};
const person = { type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const calendarSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "owner", "version", "latestVersion", "appliesTo", "rules", "savedAt", "savedBy"],
  properties: {
    id, name: { type: "string" }, owner, version: versionNumber, latestVersion: versionNumber,
    appliesTo: { type: "array", items: { type: "string", enum: ["schedules", "deadlines", "availability"] } },
    rules: businessCalendarRulesSchema, savedAt: instantSchema, savedBy: person, note: { type: "string" },
  },
};
const dayStatusSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["date", "working", "rule", "hours"],
  properties: {
    date: plainDateSchema, working: { type: "boolean" }, rule: { type: "string", enum: ["exception", "holiday", "week", "outside"] }, name: { type: "string" },
    hours: (businessCalendarRulesSchema.properties as Record<string, JsonSchema>).hours,
  },
};
const dayChangeSchema: JsonSchema = { type: "object", additionalProperties: false, required: ["date", "was", "now"], properties: { date: plainDateSchema, was: dayStatusSchema, now: dayStatusSchema } };
const candidate = { type: "object", additionalProperties: false, required: ["instant", "offsetSeconds"], properties: { instant: instantSchema, offsetSeconds: { type: "integer" } } };

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;

export const calendarOperations = {
  listTimeZones: {
    ...query, id: "calendar.timezone.list",
    acts: [{ act: "read", resource: "calendar.timezone" }],
    description: "Lists the IANA time zones this server knows, with the release of the time zone database they come from and whether the server's zones can be relied on for scheduling.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", additionalProperties: false, required: ["tzdb", "authoritative", "zones"],
      properties: {
        tzdb: { type: "string", description: "The release of the IANA time zone database, such as 2026a." },
        authoritative: { type: "boolean", description: "Whether schedules may be planned by these zones: their data passes the checks and its release is known." },
        zones: { type: "array", items: timeZoneSchema },
      },
    },
  },
  resolveTime: {
    ...query, id: "calendar.time.resolve",
    acts: [{ act: "read", resource: "calendar.timezone" }],
    description: "Converts between the kinds of time, explicitly. Give exactly one of local (a date and time on the wall, to find its instant in timeZone), instant (to find the wall clock there) or date (to find where that day starts and ends there). A local time the clocks skip or show twice is answered with the reason and the choices; give dst to choose. Nothing is read from display text.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        local: localDateTimeSchema, instant: instantSchema, date: plainDateSchema,
        timeZone: { ...timeZoneSchema, description: "The IANA zone to convert in. Left out: the caller's own time zone." },
        dst: { ...dstPolicySchema, description: "For local: what to do if the time is skipped or repeated. Left out: nothing is chosen, and the answer lists the choices." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["timeZone", "tzdb", "kind", "explanation"],
      properties: {
        timeZone: timeZoneSchema, tzdb: { type: "string", description: "The release of the time zone database the answer was worked out with." },
        kind: { type: "string", enum: ["exact", "skipped", "repeated", "local", "day"], description: "For local: exact, skipped or repeated. For instant: local. For date: day." },
        local: localDateTimeSchema, instant: instantSchema, date: plainDateSchema,
        offsetSeconds: { type: "integer", description: "Seconds east of UTC in the zone at the instant." },
        applied: { type: "string", enum: ["exact", "skip", "shiftForward", "earlier", "later"], description: "Which part of dst decided, when one was given." },
        transition: { ...instantSchema, description: "When the zone's clocks change, for a skipped or repeated time." },
        earlier: candidate, later: candidate,
        shiftedForward: { type: "object", additionalProperties: false, required: ["local", "instant"], properties: { local: localDateTimeSchema, instant: instantSchema } },
        start: { ...instantSchema, description: "For date: the first instant of the day in the zone." },
        end: { ...instantSchema, description: "For date: the first instant of the next day in the zone." },
        explanation: { type: "string", description: "The answer in words, for a person. Never an input to anything." },
      },
    },
  },
  listBusinessCalendars: {
    ...query, id: "calendar.businesscalendar.list",
    acts: [{ act: "read", resource: "calendar.businesscalendar" }],
    description: "Lists the business calendars the caller may use: the organization's and its resources', and the caller's own working hours. Each comes at its newest version, with its working days, hours, holidays and exceptions.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: calendarSchema },
  },
  getBusinessCalendar: {
    ...query, id: "calendar.businesscalendar.get",
    acts: [{ act: "read", resource: "calendar.businesscalendar", target: "id" }],
    description: "Reads a business calendar by id: its working days, hours, holidays with their source and the organization's exceptions. Give version for the rules as they were at that version, which never change; without it, the newest.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id, version: versionNumber } },
    output: calendarSchema,
  },
  compareBusinessCalendar: {
    ...query, id: "calendar.businesscalendar.compare",
    acts: [{ act: "read", resource: "calendar.businesscalendar", target: "id" }],
    description: "Shows what a change of a business calendar moves, without changing anything: the days that are worked under one version and not the other, and for each working-day deadline given, its date under both. Compare a version with a later one, or with rules not saved yet.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "version"],
      properties: {
        id, version: { ...versionNumber, description: "The version to compare from." },
        with: { ...versionNumber, description: "The version to compare with. Left out, with no rules: the newest." },
        rules: { ...businessCalendarRulesSchema, description: "Rules not saved yet, to compare with instead of a version." },
        from: { ...plainDateSchema, description: "The first day to compare. Left out: today in the calendar's zone." },
        until: { ...plainDateSchema, description: "The day to stop before. Left out: two years after from." },
        deadlines: {
          type: "array", maxItems: 500, description: "Dates worked out in working days under the first version, to see where each would fall.",
          items: { type: "object", additionalProperties: false, required: ["start", "workingDays"], properties: { start: plainDateSchema, workingDays: { type: "integer", minimum: -3660, maximum: 3660 } } },
        },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["id", "from", "until", "days", "deadlines"],
      properties: {
        id, was: businessCalendarRefSchema, now: { ...businessCalendarRefSchema, description: "The version compared with. Absent when the rules compared with are not saved." },
        from: plainDateSchema, until: plainDateSchema, days: { type: "array", items: dayChangeSchema },
        deadlines: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["start", "workingDays", "was", "now", "changed"],
            properties: { start: plainDateSchema, workingDays: { type: "integer" }, was: plainDateSchema, now: plainDateSchema, changed: { type: "boolean" } },
          },
        },
      },
    },
  },
  addWorkingDays: {
    ...query, id: "calendar.workingday.add",
    acts: [{ act: "read", resource: "calendar.businesscalendar" }],
    description: "Works out the date a number of working days after a date (before it, for a negative number) by a business calendar. The answer names the calendar version it was worked out with; give version to use that one, which gives the same answer for good.",
    input: {
      type: "object", additionalProperties: false, required: ["calendar", "start", "days"],
      properties: { calendar: id, version: versionNumber, start: plainDateSchema, days: { type: "integer", minimum: -3660, maximum: 3660, description: "Working days to count. The start itself is not counted." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["start", "workingDays", "due", "calendar"],
      properties: { start: plainDateSchema, workingDays: { type: "integer" }, due: plainDateSchema, calendar: businessCalendarRefSchema },
    },
  },
  saveBusinessCalendar: {
    ...base, id: "calendar.businesscalendar.save", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "calendar.businesscalendar", reaches: ["people"] }],
    channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
    description: "Creates a business calendar of the organization or of a resource, or saves new rules as its next version. Give expectedVersion: 0 for a new calendar, else the version the change was made from. Earlier versions stay as they were, and nothing worked out with them is rewritten.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "rules", "expectedVersion"],
      properties: {
        id, name: { type: "string", minLength: 1, maxLength: 200, description: "Its name. Needed for a new calendar." }, owner: { ...owner, description: "For a new calendar: the organization (the default) or a resource." },
        rules: businessCalendarRulesSchema, expectedVersion: { type: "integer", minimum: 0 }, note: { type: "string", maxLength: 500, description: "Why it changes, for whoever reads its versions." },
      },
    },
    output: calendarSchema,
  },
  saveWorkingHours: {
    ...base, id: "calendar.workinghours.save", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "calendar.businesscalendar" }],
    channels: ["http", "mcp", "cli"], leftOut: { automation: "Not a step of flows: a person's working hours are theirs to set, and a flow is not asked to change when its owner works." },
    description: "Saves the caller's own working hours as their personal business calendar, as its next version. Give expectedVersion: 0 the first time, else the version the change was made from.",
    input: { type: "object", additionalProperties: false, required: ["rules", "expectedVersion"], properties: { rules: businessCalendarRulesSchema, expectedVersion: { type: "integer", minimum: 0 } } },
    output: calendarSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const businessCalendarUpdated = {
  type: "calendar.businesscalendar.updated", version: 1, resource: "calendar.businesscalendar",
  description: "A business calendar was created or got a new version. Earlier versions stay; what was worked out with them is not changed by this.",
  data: {
    type: "object", additionalProperties: false, required: ["id", "version", "owner"],
    properties: { id, version: versionNumber, previousVersion: versionNumber, owner: { type: "string", enum: ["organization", "person", "resource"] } },
  },
} satisfies EventDefinition;

const appliesTo = (kind: CalendarOwner["kind"]): BusinessCalendar["appliesTo"] => kind === "organization" ? ["schedules", "deadlines"] : ["availability"];
/** A person's own working hours are kept under an id made from theirs. */
export const personalCalendarId = (user: string) => `person:${user}`;

export function calendarCapabilities(repository: CalendarRepository, events: Events, time: ITimeService): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const zoneOf = (given: TimeZoneId | undefined, context: ExecutionContext): TimeZoneId => {
    const zone = given ?? context.localization?.timeZone;
    // No zone is ever taken from the server itself (GLB-060).
    if (!zone) throw new WorkspaceError("invalid_input", "Name the time zone: the caller has none of their own here.");
    if (!time.isZone(zone)) throw new WorkspaceError("invalid_input", `"${zone}" is not a time zone this server knows. calendar.timezone.list names them.`, { hintCapabilities: ["calendar.timezone.list"] });
    return zone;
  };
  const shown = (record: BusinessCalendarRecord, version: BusinessCalendarVersion): BusinessCalendar => ({
    id: record.id, name: record.name, owner: record.owner, version: version.version, latestVersion: record.version, appliesTo: appliesTo(record.owner.kind), rules: version.rules,
    savedAt: instant(version.savedAt), savedBy: version.savedBy, ...(version.note ? { note: version.note } : {}),
  });
  /** Somebody else's working hours are theirs: they are not listed or read here (their availability comes with L1). */
  const visible = (record: BusinessCalendarRecord, context: ExecutionContext) => record.owner.kind !== "person" || record.owner.id === context.actor.id;
  async function read(context: ExecutionContext, calendar: string, version?: number) {
    const record = await repository.businessCalendar(context.workspace, calendar);
    if (!record || !visible(record, context)) throw new WorkspaceError("not_found", `There is no business calendar ${calendar}. calendar.businesscalendar.list names them.`, { hintCapabilities: ["calendar.businesscalendar.list"] });
    const kept = await repository.businessCalendarVersion(context.workspace, calendar, version ?? record.version);
    if (!kept) throw new WorkspaceError("not_found", `${record.name} has no version ${version}. Its newest is ${record.version}.`);
    return { record, version: kept };
  }
  async function save(context: ExecutionContext, input: { id: string; name?: string; owner?: CalendarOwner; rules: BusinessCalendarRules; expectedVersion: number; note?: string }) {
    const rules = checkedRules(input.rules, time.isZone);
    return repository.atomically(async (store) => {
      const current = await store.businessCalendar(context.workspace, input.id);
      if ((current?.version ?? 0) !== input.expectedVersion) {
        throw new WorkspaceError("conflict", current ? `${current.name} is at version ${current.version}. Read it again and make the change from there.` : `There is no calendar ${input.id} yet: create it with expectedVersion 0.`);
      }
      if (current && input.owner && JSON.stringify(input.owner) !== JSON.stringify(current.owner)) throw new WorkspaceError("invalid_input", "Whose a calendar is does not change. Make another calendar.");
      const name = (input.name ?? current?.name ?? "").trim();
      if (!name) throw new WorkspaceError("invalid_input", "A new calendar needs a name.");
      const at = epochMilliseconds(time.now());
      const record: BusinessCalendarRecord = { id: input.id, workspace: context.workspace, name, owner: current?.owner ?? input.owner ?? { kind: "organization" }, version: input.expectedVersion + 1, createdAt: current?.createdAt ?? at };
      const version: BusinessCalendarVersion = {
        calendar: input.id, workspace: context.workspace, version: record.version, rules, savedAt: at, savedBy: { id: context.actor.id, name: context.actor.name }, ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      };
      // The calendar's row first: its versions point at it. A version that is there already ends the change, and the row with it.
      await store.putBusinessCalendar(record);
      if (!await store.addBusinessCalendarVersion(version)) throw new WorkspaceError("conflict", `${name} changed meanwhile. Read it again and make the change from there.`);
      await events.publish(context, businessCalendarUpdated.type, { id: record.id, version: record.version, ...(current ? { previousVersion: current.version } : {}), owner: record.owner.kind }, { subject: record.id });
      return shown(record, version);
    });
  }

  const ops = calendarOperations;
  return [
    capability<Record<string, never>>(ops.listTimeZones, () => ({ tzdb: time.databaseVersion(), authoritative: time.runtime().authoritative, zones: time.zones() })),
    capability<{ local?: LocalDateTime; instant?: Instant; date?: PlainDate; timeZone?: TimeZoneId; dst?: DstPolicy }>(ops.resolveTime, (input, context) => {
      if ([input.local, input.instant, input.date].filter((value) => value !== undefined).length !== 1) throw new WorkspaceError("invalid_input", "Give exactly one of local, instant and date.");
      if (input.dst && input.local === undefined) throw new WorkspaceError("invalid_input", "dst chooses for a local time; an instant and a date have nothing to choose.");
      const timeZone = zoneOf(input.timeZone, context);
      const head = { timeZone, tzdb: time.databaseVersion() };
      if (input.instant !== undefined) {
        const local = time.toLocal(input.instant, timeZone);
        const offsetSeconds = time.offsetSeconds(timeZone, input.instant);
        return { ...head, kind: "local", instant: input.instant, local, offsetSeconds, explanation: explainResolution(local, timeZone, { kind: "exact", instant: input.instant, offsetSeconds }) };
      }
      if (input.date !== undefined) {
        const date = plainDate(parsePlainDate(input.date));
        const { start, end } = time.dayBounds(date, timeZone);
        return { ...head, kind: "day", date, start, end, explanation: `${date} in ${timeZone} runs from ${start} until ${end}.` };
      }
      const local = localDateTime(parseLocalDateTime(input.local!));
      const resolution = time.resolve(local, timeZone);
      const explanation = explainResolution(local, timeZone, resolution);
      if (resolution.kind === "exact") return { ...head, kind: "exact", local, instant: resolution.instant, offsetSeconds: resolution.offsetSeconds, ...(input.dst ? { applied: "exact" } : {}), explanation };
      const facts = resolution.kind === "skipped"
        ? { transition: resolution.transition, shiftedForward: resolution.shiftedForward }
        : { transition: resolution.transition, earlier: resolution.earlier, later: resolution.later };
      if (!input.dst) return { ...head, kind: resolution.kind, local, ...facts, explanation };
      // `reject` in a policy refuses here as it does anywhere, with the same reason and choices.
      const made = time.toInstant(local, timeZone, input.dst);
      return { ...head, kind: resolution.kind, local, ...(made.instant ? { instant: made.instant, offsetSeconds: time.offsetSeconds(timeZone, made.instant) } : {}), applied: made.applied, ...facts, explanation };
    }),
    capability<Record<string, never>>(ops.listBusinessCalendars, async (_input, context) => {
      const found: BusinessCalendar[] = [];
      for (const record of await repository.businessCalendars(context.workspace)) {
        if (!visible(record, context)) continue;
        const version = await repository.businessCalendarVersion(context.workspace, record.id, record.version);
        if (version) found.push(shown(record, version));
      }
      return found;
    }),
    capability<{ id: string; version?: number }>(ops.getBusinessCalendar, async (input, context) => { const { record, version } = await read(context, input.id, input.version); return shown(record, version); }),
    capability<{ id: string; version: number; with?: number; rules?: BusinessCalendarRules; from?: PlainDate; until?: PlainDate; deadlines?: { start: PlainDate; workingDays: number }[] }>(
      ops.compareBusinessCalendar, async (input, context) => {
        if (input.with !== undefined && input.rules) throw new WorkspaceError("invalid_input", "Compare with a version or with rules, not both.");
        const { record, version: was } = await read(context, input.id, input.version);
        const now = input.rules ? { rules: checkedRules(input.rules, time.isZone) } : (await read(context, input.id, input.with)).version;
        const from = input.from ?? dateOf(time.toLocal(time.now(), was.rules.timeZone));
        const until = input.until ?? addDays(from, 730);
        return {
          id: record.id, was: { id: record.id, version: was.version }, ..."version" in now ? { now: { id: record.id, version: now.version } } : {}, from, until,
          days: calendarChanges(was.rules, now.rules, from, until),
          deadlines: (input.deadlines ?? []).map(({ start, workingDays }) => {
            const before = addWorkingDays(was.rules, start, workingDays), after = addWorkingDays(now.rules, start, workingDays);
            return { start, workingDays, was: before, now: after, changed: before !== after };
          }),
        };
      }),
    capability<{ calendar: string; version?: number; start: PlainDate; days: number }>(ops.addWorkingDays, async (input, context) => {
      const { record, version } = await read(context, input.calendar, input.version);
      return { start: plainDate(parsePlainDate(input.start)), workingDays: input.days, due: addWorkingDays(version.rules, input.start, input.days), calendar: { id: record.id, version: version.version } };
    }),
    capability<{ id: string; name?: string; owner?: CalendarOwner; rules: BusinessCalendarRules; expectedVersion: number; note?: string }>(ops.saveBusinessCalendar, async (input, context) => {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only an organization administrator changes its business calendars.");
      if (input.owner?.kind === "person" || input.id.startsWith("person:")) throw new WorkspaceError("invalid_input", "A person's working hours are theirs to save, with calendar.workinghours.save.", { hintCapabilities: ["calendar.workinghours.save"] });
      if (input.owner?.kind === "resource" && !input.owner.id) throw new WorkspaceError("invalid_input", "Name the resource the calendar is for.");
      const { owner: given, ...rest } = input;
      return save(context, { ...rest, ...(given ? { owner: given.kind === "resource" ? { kind: "resource", id: given.id } : { kind: "organization" } } : {}) });
    }),
    capability<{ rules: BusinessCalendarRules; expectedVersion: number }>(ops.saveWorkingHours, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Working hours belong to a person.");
      return save(context, { id: personalCalendarId(context.actor.id), name: `${context.actor.name}'s working hours`, owner: { kind: "person", id: context.actor.id }, ...input });
    }),
  ];
}

export const calendarSettings: ServerConfigDefinition[] = [
  {
    key: "calendar.defaultReminderMinutes", type: "integer", default: DEFAULT_MEETING_REMINDER_MINUTES, minimum: 0, maximum: 10080,
    scopes: ["organization"] as ConfigScope[], version: 1, effect: "live", label: "Default event notification",
    description: "Minutes before an event for default notifications, including a space agent's reminder in a thread (Google Calendar's default is 10 minutes).",
  },
  {
    key: "calendar.defaultConferencing", type: "boolean", default: false,
    scopes: ["organization"] as ConfigScope[], version: 1, effect: "live", label: "Default video conferencing",
    description: "Automatically add Open Meet video conferencing to new events with guests.",
  },
  {
    key: "calendar.workingLocationEnabled", type: "boolean", default: true,
    scopes: ["organization"] as ConfigScope[], version: 1, effect: "live", label: "Working location",
    description: "Allow members to set and share their daily and repeating weekly working location on Calendar.",
  },
  {
    key: "calendar.timeInsightsEnabled", type: "boolean", default: true,
    scopes: ["organization"] as ConfigScope[], version: 1, effect: "live", label: "Time Insights",
    description: "Allow members to view personal meeting time breakdown, focus time, busiest days and top collaborators.",
  },
  {
    key: "calendar.eventsFromMail", type: "boolean", default: true,
    scopes: ["organization", "user"] as ConfigScope[], version: 1, effect: "live", label: "Events from Mail",
    description: "Allow automatic extraction of flights, hotels, reservations and invitations from readable Mail messages into Calendar.",
  },
];

export const calendar: ServerModule = {
  manifest: {
    knowledge: { bindings: [{ type: "Event", resource: "calendar.event", events: ["calendar.event.created", "calendar.event.updated", "calendar.event.deleted"] }] },
    id: "calendar", version: "0.2.0", platform: PLATFORM_API, requires: [CALENDAR_REPOSITORY, EVENTS], optional: [{ ...PROJECT_IDENTITY_PORT, lookup: "on-use" }, { ...DOCUMENTS, lookup: "on-use" }, CALENDAR_COEXISTENCE_REPOSITORY, SECRETS, { ...ADMIN_PRIVILEGES, lookup: "on-use" }, ADDRESS_BOOK, ADDRESS_BOOK_DIRECTORY, CONFIGURATION, PASSAGE_SOURCES, BITEMPORAL_KNOWLEDGE_PORT, ACCOUNT_ADDRESSES, IDENTITY, CAPABILITIES, MODELS, APPOINTMENT_MEETINGS, { ...MEET_ATTENDEE_SYNC, lookup: "on-use" }, { ...AGENT_ACCOUNTS, lookup: "on-use" }, { ...AGENT_DELEGATIONS, lookup: "on-use" }, OUTBOUND_MAIL, TIME, TASKS, AUTHORIZATION, MEMBERSHIPS, NOTIFICATIONS, LOCALIZATION, SERVER_SKILLS, DATA_EXPORTERS, REGION_POLICY, RESOURCE_LINKS], provides: [BUSY_TIME, CALL_EVENTS, CALENDAR_IMPORT_PORT, CALENDAR_OOO_PORT],
    resourceLinks: [calendarResourceLinks],
    configuration: translateSettings(calendarSettings, { "zh-CN": settingsZhCN }),
    models: [{ id: schedulingUse, kind: "chat", needs: ["structured-output"], sends: ["typed", "documents"], label: "Calendar scheduling suggestions",
      description: "Recommends optimal meeting slots, rooms and drafts across attendees' joint openings, working hours and working locations." }],
    aiFeatures: translateFeatures([{ id: schedulingUse, uses: [schedulingUse], name: "Calendar scheduling suggestions", runs: "asked",
      description: "Recommends meeting times, rooms and drafts for one-on-one or group scheduling and rescheduling. Only joint openings, room capacities, anonymous location counts and the caller's request reach the model." }], { "zh-CN": featuresZhCN }),
    events: [businessCalendarUpdated, scheduleChanged, ...Object.values(calendarEvents), ...Object.values(resourceEvents), ...Object.values(workLocationEvents), ...Object.values(mailEventEvents), ...Object.values(coexistenceEvents)],
    privileges: [
      {
        id: "calendar.resources.manage",
        name: "Calendar resources & business calendars",
        description: "Creates, edits, and deletes buildings, meeting rooms, resources, and organization business calendars.",
        acts: ["create", "edit", "delete"],
        resourceKinds: ["calendar.calendar", "calendar.businesscalendar"],
        settingPrefixes: ["calendar."],
        departmentScopable: false,
      },
      {
        id: CALENDAR_PROVIDERS_PRIVILEGE,
        name: "Calendar providers & coexistence",
        description: "Configures external calendar providers (Google Calendar, Microsoft 365, CalDAV) and controls whether members may write workspace events back to external calendars.",
        acts: ["read", "create", "edit", "delete"],
        resourceKinds: ["calendar.calendar"],
        capabilities: [
          "calendar.provider.list",
          "calendar.provider.create",
          "calendar.provider.update",
          "calendar.provider.delete",
        ],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      {
        resourceKind: "calendar.calendar",
        label: "Calendar",
        roles: [
          { role: "free_busy", coreRole: "viewer", description: "Sees only occupied free/busy intervals without event details." },
          { role: "details", coreRole: "viewer", description: "Sees all event details on the calendar." },
          { role: "edit", coreRole: "editor", description: "Creates, edits, and deletes events on the calendar." },
          { role: "manage", coreRole: "manager", description: "Manages events and sharing permissions on the calendar." },
        ],
      },
      { resourceKind: "calendar.event", label: "Calendar event", roles: [{ role: "details", coreRole: "viewer" }, { role: "edit", coreRole: "editor" }, { role: "manage", coreRole: "manager" }] },
      { resourceKind: "calendar.invitation", label: "Calendar invitation", roles: [{ role: "details", coreRole: "viewer" }, { role: "edit", coreRole: "editor" }] },
      { resourceKind: "calendar.booking", label: "Appointment booking", roles: [{ role: "details", coreRole: "viewer" }, { role: "edit", coreRole: "editor" }, { role: "manage", coreRole: "manager" }] },
      { resourceKind: "calendar.bookingpage", label: "Appointment booking page", roles: [{ role: "details", coreRole: "viewer" }, { role: "manage", coreRole: "manager" }] },
      { resourceKind: "calendar.businesscalendar", label: "Business calendar", roles: [{ role: "details", coreRole: "viewer" }, { role: "manage", coreRole: "manager" }] },
      { resourceKind: "calendar.timezone", label: "Calendar time zone data", roles: [{ role: "details", coreRole: "viewer" }] },
    ],
    notificationResources: [{ app: "calendar", type: EVENT }],
    attentionKinds: [
      {
        id: "calendar.invitation",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["calendar.event.respond"],
        p0Criteria: "Meeting invitation starting within 15 minutes awaiting attendee response.",
        description: "A calendar event invitation awaiting accept, decline, or tentative response.",
      },
      {
        id: "calendar.reminder",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Imminent meeting starting now.",
        description: "Reminder before a scheduled calendar event begins.",
      },
    ],
  },
  start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("calendar", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("calendar", async () => [{
      id: "calendar.events",
      name: "Calendar events and booking store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
    const time = services.find(TIME) ?? createTimeService();
    const repository = services.get(CALENDAR_REPOSITORY);
    const registry = services.find(CAPABILITIES);
    const memberships = services.find(MEMBERSHIPS);
    // Without the organization module there is one person, who is who they say.
    const nameOf = async (workspace: string, person: string) => memberships ? (await memberships.people(workspace, [person]))[0]?.name : person;
    const activePerson = async (workspace: string, person: string) => {
      if (!memberships) return (await nameOf(workspace, person)) !== undefined;
      if (person === LOCAL_USER && services.find(IDENTITY)?.methods().some(method => method.kind === "local")) return (await memberships.local()).id === workspace;
      return (await memberships.of(person)).some(membership => membership.id === workspace);
    };
    const access = calendarAccess(repository, services.find(AUTHORIZATION), nameOf, activePerson, () => services.find(PROJECT_IDENTITY_PORT)?.schedules);
    if (registry) services.find(PASSAGE_SOURCES)?.register("calendar.event", calendarKnowledge(registry, repository, time, access,
      workspace => context.isOn(workspace, { fresh: true })));
    services.find(RESOURCE_LINKS)?.register(calendarResourceLinkResolver({ repository, access, nameOf }));
    context.app.get<{ Querystring: { state?: string; code?: string; error?: string } }>(googleCallback, {
      preHandler: context.allow("write"),
      schema: { summary: "Return from Google Calendar sign-in", tags: ["calendar"],
        querystring: { type: "object", properties: { state: { type: "string", maxLength: 2048 }, code: { type: "string", maxLength: 4096 }, error: { type: "string", maxLength: 200 } } } },
    }, async (request, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const { code, state, error } = request.query;
      const back = "/#/calendar?googleAuth=";
      if (error || !code || !state || !registry) return reply.redirect(back + (error ? "denied" : "failed"), 303);
      try {
        const caller = contextFor(request.principal!, "http", request.id);
        const result = await registry.execute("calendar.google.finish", { code, state }, caller) as { accountId: string };
        return reply.redirect(back + "connected&account=" + encodeURIComponent(result.accountId), 303);
      } catch (failure) {
        return reply.redirect(back + (failure instanceof WorkspaceError && failure.code === "conflict" ? "changed" : "failed"), 303);
      }
    });
    const coexistence = createCalendarCoexistence({
      origin: context.config.url ?? `http://localhost:${context.config.port}`,
      repository: services.find(CALENDAR_COEXISTENCE_REPOSITORY) ?? memoryCalendarCoexistence(),
      calendarRepository: repository,
      notifications: () => services.find(NOTIFICATIONS),
      meetAttendeeSync: () => services.find(MEET_ATTENDEE_SYNC),
      tasks: services.find(TASKS),
      canRunFor: async (workspace, person) => await context.isOn(workspace, { fresh: true }) && await activePerson(workspace, person),
      people: (workspace, ids) => memberships?.people(workspace, ids) ?? Promise.resolve([]),
      meetingLink: async (caller, meetingId) => {
        if (!context.config.url || !registry) throw new WorkspaceError("precondition_failed", "A public workspace URL is required to share a meeting link.");
        const { meeting } = await registry.execute("meet.meeting.get", { meeting: meetingId }, caller) as { meeting: { code: string } };
        if (!MEETING_CODE.test(meeting.code)) throw new WorkspaceError("unavailable", "The meeting has no join code.");
        return new URL(`/#/meet/${meeting.code}`, context.config.url).href;
      },
      access,
      events: services.get(EVENTS),
      time,
      secrets: () => services.find(SECRETS),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      addressRules: async () => ({
        privateNetworks: Boolean(await services.find(CONFIGURATION)?.value<boolean>("workspace.webhooks.privateAddresses").catch(() => false)),
        loopback: Boolean(context.config.testing),
      }),
    });
    services.provide(CALENDAR_OOO_PORT, {
      async isOutOfOffice(workspace, userId, at) {
        const cals = await repository.calendars(workspace, userId);
        if (cals.length) {
          const calIds = cals.map((c) => c.id);
          const windowEvents = await repository.events(workspace, calIds, at - 86_400_000, at + 86_400_000);
          for (const ev of windowEvents) {
            if (ev.eventKind !== "outOfOffice") continue;
            if (ev.series.time.kind === "allDay") {
              const s = Date.parse(`${ev.series.time.start}T00:00:00Z`);
              const e = Date.parse(`${ev.series.time.end}T23:59:59Z`);
              if (Number.isFinite(s) && Number.isFinite(e) && at >= s && at <= e) {
                return { outOfOffice: true, until: e, summary: ev.title };
              }
            } else {
              const s = Date.parse(ev.series.time.start);
              const e = Date.parse(ev.series.time.end);
              if (Number.isFinite(s) && Number.isFinite(e) && at >= s && at <= e) {
                return { outOfOffice: true, until: e, summary: ev.title };
              }
            }
          }
        }
        // Check connected outside calendar OOO spans (CL.1: spans only, never leaking outside titles).
        const extSpans = await coexistence.externalBusySpansForUser(workspace, userId, at - 60_000, at + 60_000).catch(() => []);
        for (const span of extSpans) {
          if (span.busyKind === "out_of_office" && at >= span.startAt && at < span.endAt) {
            return { outOfOffice: true, until: span.endAt };
          }
        }
        return { outOfOffice: false };
      },
      async availability(workspace, userId, at) {
        const cals = await repository.calendars(workspace, userId);
        const primary = cals.find((c) => c.primary) ?? cals[0];
        const hoursRec = await repository.businessCalendar(workspace, `person:${userId}`);
        const hoursVer = hoursRec ? await repository.businessCalendarVersion(workspace, hoursRec.id, hoursRec.version) : undefined;
        const resolvedLoc = await services.find(LOCALIZATION)?.resolve({ workspace, user: userId }).catch(() => undefined);
        const timeZone = (hoursVer?.rules.timeZone ?? primary?.timeZone ?? resolvedLoc?.timeZone ?? "UTC") as TimeZoneId;

        // Evaluate working hours (business calendar rules when configured, else Google Calendar default Mon–Fri 09:00–17:00).
        const local = time.toLocal(instant(at), timeZone);
        const localDate = dateOf(local);
        const hmMatch = /T(\d{2}):(\d{2})/.exec(local);
        const minuteOfDay = hmMatch ? Number(hmMatch[1]) * 60 + Number(hmMatch[2]) : 0;
        const toMin = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
        let withinWorkingHours = true;
        if (hoursVer?.rules) {
          const status = dayStatus(hoursVer.rules, localDate);
          withinWorkingHours = status.working && status.hours.some((seg) => minuteOfDay >= toMin(seg.start) && minuteOfDay < toMin(seg.end));
        } else {
          // Weekday in timeZone via Intl.DateTimeFormat (Mon=1..Sun=7).
          const wdText = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(new Date(at));
          const isWeekday = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(wdText);
          withinWorkingHours = isWeekday && minuteOfDay >= 9 * 60 && minuteOfDay < 17 * 60;
        }

        let outOfOffice = false;
        let oooUntil: number | undefined;
        let oooSummary: string | undefined;
        let inFocusTime = false;
        let inMeeting = false;

        const calIds = cals.map((c) => c.id);
        const [ownedEvents, invitedEvents] = await Promise.all([
          calIds.length ? repository.events(workspace, calIds, at - 86_400_000, at + 86_400_000) : Promise.resolve([]),
          repository.invitations(workspace, userId, at - 86_400_000, at + 86_400_000).catch(() => []),
        ]);
        const seenEventIds = new Set<string>();
        const allEvents = [...ownedEvents, ...invitedEvents].filter((ev) => {
          if (seenEventIds.has(ev.id)) return false;
          seenEventIds.add(ev.id);
          return true;
        });

        const window = { from: instant(at - 86_400_000), to: instant(at + 86_400_000), viewerZone: timeZone };
        for (const ev of allEvents) {
          const declined = ev.responses?.some((r) => r.person === userId && r.response === "declined");
          if (declined) continue;
          let occs: { startAt: Instant; endAt: Instant }[] = [];
          try {
            occs = expandSeries(time, ev.series, window).map((o) => ({ startAt: o.start, endAt: o.end }));
          } catch {
            if (ev.series.time.kind === "allDay") {
              const s = Date.parse(`${ev.series.time.start}T00:00:00Z`);
              const e = Date.parse(`${ev.series.time.end}T23:59:59Z`);
              if (Number.isFinite(s) && Number.isFinite(e)) occs = [{ startAt: instant(s), endAt: instant(e) }];
            } else {
              const s = Date.parse(ev.series.time.start);
              const e = Date.parse(ev.series.time.end);
              if (Number.isFinite(s) && Number.isFinite(e)) occs = [{ startAt: instant(s), endAt: instant(e) }];
            }
          }
          for (const occ of occs) {
            const s = epochMilliseconds(occ.startAt);
            const e = epochMilliseconds(occ.endAt);
            if (at >= s && at < e) {
              if (ev.eventKind === "outOfOffice") {
                outOfOffice = true;
                oooUntil = e;
                oooSummary = ev.title;
              } else if (ev.eventKind === "focusTime") {
                inFocusTime = true;
              } else if (ev.busy !== false) {
                inMeeting = true;
              }
            }
          }
        }

        // Combine connected outside calendar busy windows for Part K attention pacing (BP81; CL.1, AC 17).
        // Spans carry ONLY startAt, endAt, busyKind — never outside titles or descriptions.
        const extSpans = await coexistence.externalBusySpansForUser(workspace, userId, at - 60_000, at + 60_000).catch(() => []);
        for (const span of extSpans) {
          if (at >= span.startAt && at < span.endAt) {
            if (span.busyKind === "out_of_office") {
              outOfOffice = true;
              oooUntil = oooUntil !== undefined ? Math.max(oooUntil, span.endAt) : span.endAt;
            } else if (span.busyKind === "focus_time") {
              inFocusTime = true;
            } else {
              inMeeting = true;
            }
          }
        }

        const busyReason = outOfOffice ? "out_of_office"
          : inMeeting ? "meeting"
          : inFocusTime ? "focus_time"
          : !withinWorkingHours ? "quiet_hours"
          : undefined;
        return {
          free: !busyReason,
          ...(busyReason ? { busyReason } : {}),
          inMeeting,
          inFocusTime,
          outOfOffice,
          ...(oooUntil !== undefined ? { oooUntil } : {}),
          ...(oooSummary ? { oooSummary } : {}),
          withinWorkingHours,
          timeZone,
        };
      },
    });
    // What else makes people busy, such as a to-do's planned block, is asked of the module that keeps it (CAL-023).
    const busySources: BusySource[] = [];
    const publishedBookings = publicBookings({ repository, time, tasks: services.find(TASKS), memberships, busySources, isOn: context.isOn, origin: context.config.url,
      addresses: () => services.find(IDENTITY)?.methods().some(method => method.kind !== "local") ? services.find(ACCOUNT_ADDRESSES) : undefined,
      meetings: () => services.find(APPOINTMENT_MEETINGS), meetingSync: () => services.find(MEET_ATTENDEE_SYNC),
      mail: () => services.find(OUTBOUND_MAIL), events: services.get(EVENTS) });
    services.find(AUTHORIZATION)?.registerPublications?.(publishedBookings.publicPages);
    publicBookingRoutes(context, publishedBookings);
    const personalTime: BusyTime = { register: source => { busySources.push(source); } };
    // Merge connected outside calendars' minimal busy spans into two-way workspace free/busy & scheduling (BP81; CL.1, AC 17).
    personalTime.register({
      module: "calendar.coexistence",
      async busy(ctx, people, range) {
        const from = epochMilliseconds(range.from);
        const to = epochMilliseconds(range.to);
        const found = new Map<string, { start: Instant; end: Instant }[]>();
        for (const person of people) {
          const spans = await coexistence.externalBusySpansForUser(ctx.workspace, person, from, to).catch(() => []);
          if (spans.length > 0) {
            found.set(person, spans.map((s) => ({ start: instant(s.startAt), end: instant(s.endAt) })));
          }
        }
        return found;
      },
    });
    services.provide(BUSY_TIME, personalTime);
    // A meeting's recording is attached to the events the meeting is held at, as Google Meet attaches it (R5).
    services.provide(CALL_EVENTS, originEvents({ repository, events: services.get(EVENTS), time, now: () => epochMilliseconds(time.now()) }));
    const icsImportDeps = {
      repository,
      access,
      events: services.get(EVENTS),
      time,
      addressBookDirectory: () => services.find(ADDRESS_BOOK_DIRECTORY),
    };
    services.provide(CALENDAR_IMPORT_PORT, createCalendarImportPort(icsImportDeps));
    // Invitees are told through the notifications module, each in their own language and zone (G7, GLB-025).
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("calendar", invitationTexts);
    const localization = services.find(LOCALIZATION);
    const tasks = services.find(TASKS);
    const reminders = notifications && tasks && eventReminders({
      repository,
      access,
      events: services.get(EVENTS),
      tasks,
      time,
      notifications,
      resolve: localization?.resolve,
      enabled: workspace => context.isOn(workspace, { fresh: true }),
      attendingAvailability: async (ctx, meetingId) => {
        const sync = services.find(MEET_ATTENDEE_SYNC);
        if (!sync?.attendingAvailability) {
          return { available: false, adminEnabled: false, modelConfigured: false };
        }
        return sync.attendingAvailability(ctx, meetingId);
      },
    });
    const invitations = notifications && createInvitations({
      notifications, time, ...(localization ? { resolve: localization.resolve } : {}),
      // Addresses for the iTIP object an invitation carries by mail (RFC 5546).
      ...(memberships ? { people: (workspace: string, ids: string[]) => memberships.people(workspace, ids) } : {}),
    });
    // Organization data export (Takeout; BP18, ADP-050): exports calendars, events and business calendars.
    services.find(DATA_EXPORTERS)?.register({
      id: "calendar",
      name: "Calendar",
      description: "Organization calendars, events and business calendars (excluding guest management tokens).",
      moduleId: "calendar",
      async export(request, writer) {
        const userFilter = request.users ? new Set(request.users) : undefined;
        const owners = request.users ? [...request.users] : (await memberships?.memberIds?.(request.workspace)) ?? [];
        const calendars = [];
        for (const owner of owners) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          calendars.push(...await repository.calendars(request.workspace, owner));
        }
        const calendarIds = calendars.map((entry) => entry.id);
        const events = [];
        for (let start = 0; start < calendarIds.length; start += 500) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          const chunk = calendarIds.slice(start, start + 500);
          events.push(...await repository.events(request.workspace, chunk, -8_640_000_000_000_000, 8_640_000_000_000_000));
        }
        const allBusiness = await repository.businessCalendars(request.workspace);
        // When scoped to specific users, omit org-wide/resource business calendars and keep only those owned by scoped users.
        const business = userFilter
          ? allBusiness.filter((entry) => entry.owner.kind === "person" && userFilter.has(entry.owner.id))
          : allBusiness;
        writer.addJson("calendars.json", {
          workspace: request.workspace,
          count: calendars.length,
          calendars: calendars.map((cal) => ({
            id: cal.id, owner: cal.owner, name: cal.name, ...(cal.description ? { description: cal.description } : {}),
            color: cal.color, ...(cal.timeZone ? { timeZone: cal.timeZone } : {}), primary: cal.primary,
            organization: cal.organization, createdAt: cal.createdAt, updatedAt: cal.updatedAt,
          })),
        });
        writer.addJson("events.json", {
          workspace: request.workspace,
          count: events.length,
          events: events.map((ev) => ({
            id: ev.id, calendar: ev.calendar, title: ev.title, ...(ev.description ? { description: ev.description } : {}),
            ...(ev.location ? { location: ev.location } : {}), series: ev.series, attendees: ev.attendees,
            busy: ev.busy, visibility: ev.visibility, createdBy: ev.createdBy, createdAt: ev.createdAt, updatedAt: ev.updatedAt,
          })),
        });
        writer.addJson("business-calendars.json", {
          workspace: request.workspace,
          count: business.length,
          businessCalendars: business.map((entry) => ({
            id: entry.id, name: entry.name, owner: entry.owner, version: entry.version, createdAt: entry.createdAt,
          })),
        });
      },
    });
    const configuration = services.find(CONFIGURATION);
    const defaultReminderMinutes = async (workspace: string) =>
      await configuration?.value<number>("calendar.defaultReminderMinutes", placesOf(workspace)) ?? DEFAULT_MEETING_REMINDER_MINUTES;
    const defaultConferencing = async (workspace: string) =>
      await configuration?.value<boolean>("calendar.defaultConferencing", placesOf(workspace)) === true;
    const workingLocationEnabled = async (workspace: string) =>
      await configuration?.value<boolean>("calendar.workingLocationEnabled", placesOf(workspace)) !== false;
    const timeInsightsEnabled = async (workspace: string) =>
      await configuration?.value<boolean>("calendar.timeInsightsEnabled", placesOf(workspace)) !== false;
    return {
      capabilities: [
        ...eventCapabilities({ knowledge: () => services.find(BITEMPORAL_KNOWLEDGE_PORT), documents: () => services.find(DOCUMENTS), repository, access, reminders, events: services.get(EVENTS), time, busySources, personalTime, enabled: workspace => context.isOn(workspace, { fresh: true }), defaultConferencing, defaultReminderMinutes, workingLocationEnabled, models: () => services.find(MODELS), registry: () => services.find(CAPABILITIES), agentAccounts: () => services.find(AGENT_ACCOUNTS), delegations: () => services.find(AGENT_DELEGATIONS), meetAttendeeSync: () => services.find(MEET_ATTENDEE_SYNC), addressBook: () => services.find(ADDRESS_BOOK), addressBookDirectory: () => services.find(ADDRESS_BOOK_DIRECTORY), writeExternalEvent: coexistence.tryWriteCreatedEvent, queueGoogleCancellation: coexistence.queueGoogleCancellation, ...(memberships ? { memberships } : {}), ...(invitations ? { invitations } : {}) }),
        ...calendarCapabilities(repository, services.get(EVENTS), time),
        ...visitorBookingCapabilities(publishedBookings),
        ...appointmentCapabilities(repository, access, time, services.get(EVENTS)),
        ...resourceCapabilities(repository, access, services.get(EVENTS), time),
        ...workLocationCapabilities({ repository, access, events: services.get(EVENTS), time, workingLocationEnabled }),
        insightsCapability({ repository, time, ...(memberships ? { memberships } : {}), timeInsightsEnabled }),
        ...mailEventCapabilities({ repository, access, events: services.get(EVENTS), time, ...(configuration ? { configuration } : {}), registry: () => services.find(CAPABILITIES) }),
        calendarIcsImportCapability(icsImportDeps),
        ...coexistence.capabilities,
      ],
    };
  },
};
