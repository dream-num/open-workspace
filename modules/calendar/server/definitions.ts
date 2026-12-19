import { scheduleChangeSchema, type ScheduleChange } from "@open-workspace/core/projects";
import type { GuestPermissions } from "@open-workspace/calendar-contracts/event";
import { mentionCreatedEvent, mentionRemovedEvent } from "@open-workspace/core/mention";
import { eventLinesSchema as descriptionLinesSchema, type DescriptionLine } from "@open-workspace/calendar-contracts/booking";
import type { ExternalWriteOutcome } from "@open-workspace/calendar-contracts/coexistence";
import { calendarEventAgendaSchema, type CalendarEventAgenda } from "@open-workspace/core/call-agenda";
import { CALL_ATTEND_DEFAULTS } from "@open-workspace/core/call-agent";
import { externalSyncSchema } from "./coexistence.ts";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { dstPolicySchema, instantSchema, plainDateSchema, timeZoneSchema, type Instant, type TimeZoneId } from "@open-workspace/core/localization";
import type { EventTime, SeriesOverride } from "@open-workspace/intl/recurrence";
import type { CalendarKind, EventKind, EventMailSource, OrganizationAccess } from "./repository.ts";
import { eventResourceSchema, type EventResourceView } from "./resources.ts";

/*
 * The calendar's calendars, events, free and busy and sharing, as programs and the page see them (L1; COM-07,
 * GLB-029 to GLB-031). Times go in and come out as the kinds of time of platform/intl: an all-day event as dates with
 * an exclusive end, a timed one as a local time in its own zone with its policy for daylight saving time, never as
 * instants alone. Occurrences are worked out for the range asked and the viewer's zone; what is kept is the series.
 */

/** How far a calendar is shared with someone, as Google Calendar's Share dialog names it. Each includes the ones before it. */
export const accessLevels = ["freeBusy", "read", "write", "manage"] as const;
export type AccessLevel = (typeof accessLevels)[number];

export interface PersonView { id: string; name?: string; picture?: string }

export interface CalendarView {
  id: string;
  name: string;
  description?: string;
  color: string;
  timeZone?: TimeZoneId;
  primary: boolean;
  kind?: CalendarKind;
  subscribed?: boolean;
  owner: PersonView;
  /** What the caller may do with it. */
  access: AccessLevel;
  organization: OrganizationAccess;
  remindersAvailable?: true;
  defaultReminderMinutes?: number;
  defaultConferencing?: true;
  version: number;
}

export interface EventView {
  scheduleChanges?: ScheduleChange[];
  id: string;
  calendar: string;
  uid: string;
  reminderMinutes?: number | null;
  time: EventTime;
  recurrence?: string;
  exdates?: string[];
  rdates?: string[];
  overrides?: SeriesOverride[];
  title: string;
  description?: string;
  location?: string;
  eventKind?: EventKind;
  autoDecline?: boolean;
  declineMessage?: string;
  resources?: EventResourceView[];
  mailSource?: EventMailSource;
  conferenceUrl?: string;
  attendees: PersonView[];
  attachments: { type: string; id: string }[];
  agenda?: CalendarEventAgenda;
  color?: string;
  descriptionLines?: DescriptionLine[];
  guestPermissions?: GuestPermissions;
  busy: boolean;
  visibility: "default" | "public" | "private";
  /** The settings left to their defaults when it was made: `dst` when the policy for daylight saving time was not chosen. */
  defaults?: string[];
  version: number;
  createdBy: string;
  createdAt: Instant;
  updatedAt: Instant;
  /** Whether the caller may change it. */
  canEdit: boolean;
  /** The caller sees it because they are invited, not because the calendar is shared with them. */
  invited?: true;
  /** A private event of a calendar the caller only reads: they see that it is busy, and nothing else. */
  hidden?: true;
  /** G7: people invited to one occurrence only. */
  occurrences?: { recurrenceId: string; attendees: PersonView[]; excluded?: string[]; unanswered?: string[] }[];
  /** G7 & MA10: what invitees answered, for the whole event or one occurrence. */
  responses?: { person: string; recurrenceId?: string; response: "accepted" | "declined" | "tentative" | "agent"; declineMessage?: string; agentName?: string; label?: string; update?: string }[];
  /** MA10: whether a linked Meet meeting allows attending agents (present when linked). */
  allowAttendingAgents?: boolean;
  /** BP81: optional write-back outcome when `writeToExternal: true` was requested on create. */
  externalSync?: ExternalWriteOutcome;
}

export interface OccurrenceView {
  meeting?: boolean;
  /** The event's id and the occurrence's `recurrenceId`: the same for everyone, whatever zone they look in. */
  id: string;
  event: string;
  calendar: string;
  recurrenceId: string;
  time: EventTime;
  start: Instant;
  end: Instant;
  title: string;
  location?: string;
  conferenceUrl?: string;
  eventKind?: EventKind;
  resources?: EventResourceView[];
  busy: boolean;
  visibility: EventView["visibility"];
  recurring: boolean;
  color: string;
  canEdit: boolean;
  changed?: true;
  /** A zoned occurrence whose local start was skipped or repeated, and what the event's policy made of it. */
  applied?: string;
  invited?: true;
  hidden?: true;
  /** G7 & MA10: what the caller answered for this occurrence, or for the whole event. */
  response?: "accepted" | "declined" | "tentative" | "agent";
}

const calendarId = { type: "string", minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9][A-Za-z0-9._:@-]*$", description: "A calendar's id. A person's own calendar is primary:<their id>." };
const eventId = { type: "string", minLength: 1, maxLength: 200, description: "An event's id, as calendar.event.list or calendar.event.create gave it." };
const personId = { type: "string", minLength: 1, maxLength: 200, description: "A member of the organization, by id." };
const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "A color as #rrggbb." };
const level = { type: "string", enum: [...accessLevels], description: "freeBusy: when it is busy, nothing else. read: every event's details. write: change events. manage: change events and who it is shared with." };
const organization = { type: "string", enum: ["none", "freeBusy", "read"], description: "What every member of the organization sees of it without its being shared with them: nothing, free and busy, or every detail." };
const version = { type: "integer", minimum: 0 };
const reminderMinutes = { type: ["integer", "null"], minimum: 0, maximum: 10080, description: "Minutes before the occurrence to notify only the caller. Zero means at the start and null switches reminders off." };
const guestPermissions: JsonSchema = {
  type: "object", additionalProperties: false, required: ["modify", "invite", "seeList"],
  properties: { modify: { type: "boolean" }, invite: { type: "boolean" }, seeList: { type: "boolean" } },
  description: "Direct invitees can edit event details, add guests or see the roster. Defaults: no edits, no invitations, roster visible.",
};
const person: JsonSchema = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" }, name: { type: "string" }, picture: { type: "string" } } };
const resource: JsonSchema = {
  type: "object", additionalProperties: false, required: ["type", "id"], description: "A file it links, by its resource. Being invited gives no access to it.",
  properties: { type: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-z0-9.]*$", description: "The resource's type, such as drive.file." }, id: { type: "string", minLength: 1, maxLength: 200 } },
};

/** When an event is: one of four kinds, each with its own fields. */
export const eventTimeSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["kind", "start", "end"],
  description: "When the event is. allDay: start and end are dates, the end exclusive (a one-day event on 2026-11-20 ends 2026-11-21). zoned: start and end are local times (2026-11-20T09:00) in timeZone, the caller's own when left out, with dst saying what to do when the clocks skip or repeat the start. floating: local times in no zone, the same wall clock for everyone. instant: start and end are instants in UTC.",
  properties: {
    kind: { type: "string", enum: ["allDay", "zoned", "floating", "instant"] },
    start: { type: "string", description: "A date, a local time or an instant, by kind." },
    end: { type: "string", description: "A date (exclusive), a local time or an instant, by kind." },
    timeZone: { ...timeZoneSchema, description: "For zoned: the IANA zone the local times are in. Left out: the caller's own time zone." },
    dst: { ...dstPolicySchema, description: "For zoned: what to do when the clocks skip or repeat a start. Left out: the start must exist once, and later occurrences are read as RFC 5545 reads them (shiftForward, earlier); a flow's default is skip and earlier (GLB-030)." },
  },
};
const overrideSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["recurrenceId"],
  properties: { recurrenceId: { type: "string", description: "The start the rule gave the occurrence." }, time: eventTimeSchema, cancelled: { type: "boolean" } },
};

export const calendarSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "color", "primary", "owner", "access", "organization", "version"],
  properties: {
    id: calendarId, name: { type: "string" }, description: { type: "string" }, color, timeZone: timeZoneSchema, primary: { type: "boolean", description: "The person's own calendar, which cannot be deleted." },
    kind: { type: "string", enum: ["personal", "team"], description: "Whether this is a personal calendar or a shared team calendar." },
    subscribed: { type: "boolean", description: "True when the caller subscribed to this shared or organization calendar." },
    owner: person, access: level, organization, version, remindersAvailable: { type: "boolean", description: "Can the caller choose private reminders?" },
    defaultReminderMinutes: { type: "integer", minimum: 0, maximum: 10080 },
    defaultConferencing: { type: "boolean", description: "Whether the organization automatically adds video conferencing to new events with guests." },
  },
};
const eventKindSchema: JsonSchema = { type: "string", enum: ["default", "outOfOffice", "focusTime"], description: "Regular event, out-of-office block, or focus time." };
const mailSourceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["mailbox", "messageId", "subject", "category"],
  properties: {
    mailbox: { type: "string" }, messageId: { type: "string" }, subject: { type: "string" },
    category: { type: "string", enum: ["invite", "flight", "hotel", "reservation", "event"] },
  },
};
const responseValue = { type: "string", enum: ["accepted", "declined", "tentative", "agent"], description: "Going (accepted), not going (declined), maybe (tentative), or sending your Workspace Agent to attend for you (agent)." };
const responseSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["person", "response"],
  properties: {
    person: { type: "string" },
    recurrenceId: { type: "string", description: "The occurrence answered for; absent, the whole event." },
    response: responseValue,
    declineMessage: { type: "string", maxLength: 500, description: "Automatic decline note visible only to the organizer and the respondent." },
    agentName: { type: "string", description: "The attending agent's name when response is agent." },
    label: { type: "string", description: "Display label such as 'Pico · attending for Carol' when response is agent." },
    update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters, description: "Your own private prepared update for your attending agent; returned only to you." },
  },
};
export const eventSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "calendar", "uid", "time", "title", "attendees", "attachments", "busy", "visibility", "version", "createdBy", "createdAt", "updatedAt", "canEdit"],
  properties: {
    id: eventId, calendar: calendarId, uid: { type: "string", description: "The iCalendar UID: the same wherever the event goes." }, time: eventTimeSchema,
    recurrence: { type: "string", description: "An RFC 5545 RRULE, run on the event's own wall clock." },
    exdates: { type: "array", items: { type: "string" }, description: "Occurrences taken out, by recurrenceId." }, rdates: { type: "array", items: { type: "string" } },
    overrides: { type: "array", items: overrideSchema, description: "Occurrences changed or cancelled apart from their series." },
    title: { type: "string" }, description: { type: "string" }, location: { type: "string" },
    eventKind: eventKindSchema, autoDecline: { type: "boolean" }, declineMessage: { type: "string" },
    resources: { type: "array", items: eventResourceSchema }, mailSource: mailSourceSchema, conferenceUrl: { type: "string" },
    color, guestPermissions, descriptionLines: descriptionLinesSchema,
    attendees: { type: "array", items: person }, attachments: { type: "array", items: resource }, agenda: calendarEventAgendaSchema,
    busy: { type: "boolean", description: "Whether it counts as busy in free and busy." }, visibility: { type: "string", enum: ["default", "public", "private"] },
    defaults: { type: "array", items: { type: "string" }, description: "Settings left to their defaults when it was made." },
    scheduleChanges: { type: "array", items: scheduleChangeSchema },
    version, reminderMinutes, createdBy: { type: "string" }, createdAt: instantSchema, updatedAt: instantSchema, canEdit: { type: "boolean" },
    invited: { type: "boolean", description: "Seen because the caller is invited." }, hidden: { type: "boolean", description: "A private event the caller sees only as busy." },
    occurrences: {
      type: "array", description: "Additional guests, excluded series guests and pending replies for one occurrence.",
      items: { type: "object", additionalProperties: false, required: ["recurrenceId", "attendees"], properties: {
        recurrenceId: { type: "string" }, attendees: { type: "array", items: person },
        excluded: { type: "array", items: { type: "string" } }, unanswered: { type: "array", items: { type: "string" } },
      } },
    },
    responses: { type: "array", items: responseSchema, description: "What invitees answered, for the whole event or for one occurrence." },
    allowAttendingAgents: { type: "boolean", description: "Whether a linked meeting allows invitees to send their personal agent to attend (AGH-190)." },
    externalSync: externalSyncSchema,
  },
};
const occurrenceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "event", "calendar", "recurrenceId", "time", "start", "end", "title", "busy", "visibility", "recurring", "color", "canEdit"],
  properties: {
    id: { type: "string", description: "The event's id and the occurrence's recurrenceId." }, event: eventId, calendar: calendarId,
    recurrenceId: { type: "string", description: "The start its rule gave it: a date, a local time or an instant, by the series' kind of time." },
    time: eventTimeSchema, start: instantSchema, end: instantSchema, title: { type: "string" }, location: { type: "string" }, conferenceUrl: { type: "string" },
    eventKind: eventKindSchema, resources: { type: "array", items: eventResourceSchema },
    busy: { type: "boolean" },
    visibility: { type: "string", enum: ["default", "public", "private"] }, recurring: { type: "boolean" }, color, canEdit: { type: "boolean" },
    changed: { type: "boolean", description: "Changed apart from its series." }, applied: { type: "string", description: "What the event's policy made of a start the clocks skipped or repeated." },
    meeting: { type: "boolean" }, invited: { type: "boolean" }, hidden: { type: "boolean" },
    response: { ...responseValue, description: "What the caller answered for this occurrence: its own answer, else the one for the whole event." },
  },
};
const accessListSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["calendar", "owner", "organization", "entries"],
  properties: {
    calendar: calendarId, owner: person, organization,
    entries: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["subject", "level"],
        properties: { subject: { type: "object", description: "A person (kind user), a group of the organization (kind group), or a preset target audience (kind organization.audience), with its id." }, name: { type: "string" }, level },
      },
    },
  },
};
const subjectSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["kind", "id"], description: "Whom: a person, a group, or a preset target audience of the organization.",
  properties: { kind: { type: "string", enum: ["user", "group", "organization.audience"] }, id: { type: "string", minLength: 1, maxLength: 200 } },
};
const range = {
  from: { ...instantSchema, description: "The first instant of the range." },
  to: { ...instantSchema, description: "The instant the range ends before. At most 400 days after from." },
};
const scope = { type: "string", enum: ["all", "this", "following"], description: "For an event that repeats: every occurrence (the default), only the one named by recurrenceId, or that one and the ones after it." };

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...everywhere, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] } } as const;

export const eventOperations = {
  listCalendars: {
    ...query, id: "calendar.calendar.list",
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists the calendars the caller has: their own calendar first, the others they made, then those shared with them, each with what the caller may do with it (freeBusy, read, write or manage), its color and its time zone.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: calendarSchema },
  },
  createCalendar: {
    ...command, id: "calendar.calendar.create",
    acts: [{ act: "create", resource: "calendar.calendar", undo: "calendar.calendar.delete" }],
    description: "Makes a new personal or shared team calendar: a name, optional description, color, time zone, kind (personal or team), organization visibility, and optional initial shared members or groups. Answers with the calendar.",
    input: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 2000 }, color, timeZone: timeZoneSchema,
        kind: { type: "string", enum: ["personal", "team"], description: "Personal calendar (default) or shared team calendar." },
        organization,
        members: {
          type: "array", maxItems: 100, description: "Optional initial people or groups to share this calendar with.",
          items: { type: "object", additionalProperties: false, required: ["subject", "level"], properties: { subject: subjectSchema, level } },
        },
      },
    },
    output: calendarSchema,
  },
  discoverCalendars: {
    ...query, id: "calendar.calendar.discover",
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists discoverable shared team and organization calendars in the caller's workspace that the caller may view or subscribe to, with live access level and current subscription state.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200, description: "Optional name or description substring filter." },
        kind: { type: "string", enum: ["personal", "team"], description: "Optional filter by calendar kind." },
      },
    },
    output: { type: "object", additionalProperties: false, required: ["calendars"], properties: { calendars: { type: "array", items: calendarSchema } } },
  },
  subscribeCalendar: {
    ...command, id: "calendar.calendar.subscribe", idempotent: true,
    acts: [{ act: "read", resource: "calendar.calendar", target: "calendar" }],
    description: "Subscribes the caller to a discoverable shared team or organization calendar in their workspace so it appears in their calendar list and grid.",
    input: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId } },
    output: { type: "object", additionalProperties: false, required: ["calendar", "subscribed"], properties: { calendar: calendarSchema, subscribed: { type: "boolean" } } },
  },
  unsubscribeCalendar: {
    ...command, id: "calendar.calendar.unsubscribe", idempotent: true,
    acts: [{ act: "read", resource: "calendar.calendar", target: "calendar" }],
    description: "Removes a subscribed shared team or organization calendar from the caller's calendar list without changing the calendar or its sharing permissions.",
    input: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId } },
    output: { type: "object", additionalProperties: false, required: ["calendar", "subscribed"], properties: { calendar: calendarId, subscribed: { type: "boolean" } } },
  },
  updateCalendar: {
    ...command, id: "calendar.calendar.update",
    acts: [{ act: "edit", resource: "calendar.calendar", target: "calendar", reaches: ["people"] }],
    description: "Changes a calendar's name, description, color, time zone, or what every member of the organization sees of it (none, freeBusy or read). Needs manage access and the version the change was made from. Answers with the calendar.",
    input: {
      type: "object", additionalProperties: false, required: ["calendar", "expectedVersion"],
      properties: {
        calendar: calendarId, name: { type: "string", minLength: 1, maxLength: 200 }, description: { type: "string", maxLength: 2000 }, color, timeZone: timeZoneSchema, organization,
        expectedVersion: { ...version, description: "The calendar's version the change was made from: 0 for a person's own calendar not changed yet." },
      },
    },
    output: calendarSchema,
  },
  deleteCalendar: {
    ...command, id: "calendar.calendar.delete", effect: "destructive",
    acts: [{ act: "delete", resource: "calendar.calendar", target: "calendar" }],
    description: "Deletes a calendar the caller made, with all of its events, and stops it being shared. A person's own calendar is not deleted. Answers with the calendar's id.",
    input: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId } },
    output: { type: "object", additionalProperties: false, required: ["calendar", "deleted"], properties: { calendar: calendarId, deleted: { type: "boolean" } } },
  },
  listEvents: {
    ...query, id: "calendar.event.list",
    acts: [{ act: "read", resource: "calendar.event" }],
    description: "With ids alone, returns visible series summaries for linked events, without descriptions or hidden guests. Otherwise lists the occurrences of events between two instants, worked out from each event's series for the viewer's time zone: each with its kind of time, its start and end instants, its title and its calendar's color. Without calendars, the caller's calendars and shared calendars they read, and the events they are invited to. A private event of a calendar the caller only reads is shown as busy, without details; a calendar shared for free and busy only is refused here: calendar.freebusy.query answers for it.",
    input: {
      type: "object", additionalProperties: false,
      oneOf: [{ required: ["from", "to"], not: { required: ["ids"] } }, { required: ["ids"], maxProperties: 1 }],
      properties: {
        ids: { type: "array", minItems: 1, maxItems: 100, items: eventId, description: "Only these event summaries, omitting inaccessible events." },
        search: { type: "object", additionalProperties: false, description: "Search readable event details in a range of up to eleven years. Private busy placeholders are excluded.", properties: {
          words: { type: "string", maxLength: 500 }, without: { type: "string", maxLength: 500 },
          location: { type: "string", maxLength: 500 }, person: { type: "string", maxLength: 500 },
        } },
        calendars: { type: "array", maxItems: 50, items: calendarId, description: "The calendars to read. Left out: every calendar the caller reads, and their invitations." },
        ...range, to: { ...instantSchema, description: "Exclusive end. The maximum range is 400 days, or eleven years with search." }, timeZone: { ...timeZoneSchema, description: "Whose wall clock all-day and floating events are placed on. Left out: the caller's own." },
      },
    },
    output: { oneOf: [{
      type: "object", additionalProperties: false, required: ["timeZone", "from", "to", "occurrences"],
      properties: { timeZone: timeZoneSchema, from: instantSchema, to: instantSchema, occurrences: { type: "array", items: occurrenceSchema } },
    }, {
      type: "object", additionalProperties: false, required: ["series"],
      properties: { series: { type: "array", items: {
        type: "object", additionalProperties: false, required: ["id", "calendar", "time", "title", "updatedAt", "attendees", "attachments", "resources"],
        properties: {
          id: eventId, calendar: calendarId, time: eventTimeSchema, title: { type: "string" }, updatedAt: instantSchema,
          recurring: { type: "boolean" }, attendees: { type: "array", items: person }, attachments: { type: "array", items: resource },
          resources: { type: "array", items: eventResourceSchema },
        },
      } } },
    }] },
  },
  getEvent: {
    ...query, id: "calendar.event.get",
    acts: [{ act: "read", resource: "calendar.event", target: "event" }],
    description: "Reads one event with its series: its kind of time, zone and policy, its rule, exceptions and changed occurrences, its details, attendees and linked files, and whether the caller may change it. Needs read access to its calendar, or an invitation; invitations give no access to the files it links.",
    input: { type: "object", additionalProperties: false, required: ["event"], properties: { event: eventId } },
    output: eventSchema,
  },
  setReminder: {
    ...command, id: "calendar.reminder.set", idempotent: true,
    acts: [{ act: "read", resource: "calendar.event", target: "event" }],
    description: "Choose or turn off the caller's own notification for a readable Calendar event and its future occurrences. Other people and their settings are unaffected.",
    input: { type: "object", additionalProperties: false, required: ["event", "minutes"], properties: { event: eventId, minutes: reminderMinutes } },
    output: { type: "object", additionalProperties: false, required: ["minutes"], properties: { minutes: reminderMinutes } },
  },
  createEvent: {
    ...command, id: "calendar.event.create",
    acts: [
      { act: "create", resource: "calendar.event", reaches: ["people"], undo: "calendar.event.delete" },
      { act: "change_guests", resource: "calendar.event", reaches: ["people"], when: "guestPermissions" },
      { act: "change_guests", resource: "calendar.event", reaches: ["people"], when: "attendees" },
      { act: "send_invitation", resource: "calendar.invitation", reaches: ["people", "outside"], when: "attendees" },
    ],
    description: "Creates an event in a calendar the caller may write to (their own when left out): a title, when it is (all-day dates, a local time in a zone, a floating time or instants), optionally a repetition rule (RRULE), a description, a location, attendees by member id, linked files, whether it shows as busy and its visibility. A start the clocks skip or repeat is refused with the reason and the choices until dst chooses. Answers with the event.",
    input: {
      type: "object", additionalProperties: false, required: ["time"],
      properties: {
        reminderMinutes, calendar: { ...calendarId, description: "The calendar to put it in. Left out: the caller's own." }, title: { type: "string", maxLength: 1024 }, time: eventTimeSchema,
        recurrence: { type: "string", maxLength: 1024, description: "An RFC 5545 RRULE, such as FREQ=WEEKLY;BYDAY=MO, run on the event's own wall clock." },
        guestPermissions, color: { ...color, type: ["string", "null"], description: "Event color as #rrggbb, or null to follow the calendar." }, descriptionLines: descriptionLinesSchema,
        description: { type: "string", maxLength: 8000 }, location: { type: "string", maxLength: 1024 }, attendees: { type: "array", maxItems: 200, items: personId },
        resources: { type: "array", maxItems: 25, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Optional conference room or equipment resource IDs to book (auto-accepted when free, auto-declined on conflict)." },
        eventKind: eventKindSchema,
        autoDecline: { type: "boolean", description: "For outOfOffice (default true) or focusTime: automatically decline overlapping meeting invitations." },
        declineMessage: { type: "string", maxLength: 500, description: "Optional decline note for out-of-office or focus-time auto-declines." },
        attachments: { type: "array", maxItems: 50, items: resource }, agenda: calendarEventAgendaSchema, busy: { type: "boolean", description: "Left out: busy, and free for an all-day event, as Google Calendar has it." },
        visibility: { type: "string", enum: ["default", "public", "private"] },
        writeToExternal: { type: "boolean", description: "Optional write-back to the caller's connected outside calendar (Google, Microsoft 365, or CalDAV) when both organization and personal write-back are enabled." },
        externalAccountId: { type: "string", minLength: 1, maxLength: 200, description: "Optional specific connected external calendar account id when writeToExternal is true." },
      },
    },
    output: eventSchema,
  },
  updateEvent: {
    ...command, id: "calendar.event.update",
    acts: [
      { act: "edit", resource: "calendar.event", target: "event", reaches: ["people"] },
      { act: "change_guests", resource: "calendar.event", target: "event", reaches: ["people"], when: "guestPermissions" },
      { act: "change_guests", resource: "calendar.event", target: "event", reaches: ["people"], when: "attendees" },
      { act: "send_invitation", resource: "calendar.invitation", reaches: ["people", "outside"], when: "attendees" },
      { act: "send_invitation", resource: "calendar.invitation", reaches: ["people", "outside"], when: "time" },
      { act: "send_invitation", resource: "calendar.invitation", reaches: ["people", "outside"], when: "recurrence" },
    ],
    description: "Changes an event, from the version the change was made from. For an event that repeats, scope says which occurrences: all of them, only this one (named by recurrenceId: its time, and its guests, which invites people to that occurrence only and sends them an invitation for it alone) or this and the following ones, which become an event of their own. A change of the series' time drops the changes made to single occurrences and names them in dropped. Answers with the event changed (the new one for following) and what was dropped.",
    input: {
      type: "object", additionalProperties: false, required: ["event", "expectedVersion"],
      properties: {
        event: eventId, expectedVersion: version, scope, recurrenceId: { type: "string", description: "For this and following: the occurrence, by the start its rule gave it." },
        reminderMinutes, calendar: { ...calendarId, description: "Moves the event to another calendar the caller may write to." },
        title: { type: "string", maxLength: 1024 }, time: eventTimeSchema, recurrence: { type: ["string", "null"], maxLength: 1024, description: "A new RRULE, or null for no repetition." },
        guestPermissions, color: { ...color, type: ["string", "null"], description: "Event color as #rrggbb, or null to follow the calendar." }, descriptionLines: descriptionLinesSchema,
        description: { type: "string", maxLength: 8000 }, location: { type: "string", maxLength: 1024 }, attendees: { type: "array", maxItems: 200, items: personId },
        resources: { type: "array", maxItems: 25, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Updated conference room or equipment resource IDs (re-evaluated for booking conflicts)." },
        eventKind: eventKindSchema,
        autoDecline: { type: "boolean" },
        declineMessage: { type: "string", maxLength: 500 },
        attachments: { type: "array", maxItems: 50, items: resource }, agenda: calendarEventAgendaSchema, busy: { type: "boolean" }, visibility: { type: "string", enum: ["default", "public", "private"] },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["event"],
      properties: { event: eventSchema, dropped: { type: "array", items: { type: "string" }, description: "Occurrences whose own changes no longer apply." } },
    },
  },
  deleteEvent: {
    ...command, id: "calendar.event.delete", effect: "destructive",
    acts: [
      { act: "delete", resource: "calendar.event", target: "event", reaches: ["people"] },
      { act: "cancel_invitation", resource: "calendar.invitation", reaches: ["people", "outside"] },
    ],
    description: "Deletes an event, or for one that repeats only the occurrence named by recurrenceId (scope this) or it and the ones after it (scope following). Whoever is invited is told: of the whole event, or of that one occurrence only. Needs write access to its calendar. Answers with what is left of the event, if anything.",
    input: {
      type: "object", additionalProperties: false, required: ["event"],
      properties: { event: eventId, scope, recurrenceId: { type: "string", description: "The occurrence, by the start its rule gave it." }, expectedVersion: version },
    },
    output: { type: "object", additionalProperties: false, required: ["deleted"], properties: { deleted: { type: "boolean", description: "The whole event is gone." }, event: eventSchema } },
  },
  respond: {
    ...command, id: "calendar.event.respond",
    acts: [{ act: "respond", resource: "calendar.invitation", reaches: ["people"] }],
    description: "Answers an invitation as the caller: going (accepted), not going (declined), maybe (tentative), or sending your personal Workspace Agent (agent, with an optional short prepared update read aloud verbatim if called upon; invited org members in person only, never guests), for the whole event or, with recurrenceId, for that one occurrence only. Or takes the iTIP reply (RFC 5546) a mail program wrote to the invitation it was sent, given as ics: its ATTENDEE must be the caller's own address, and a RECURRENCE-ID in it answers for that occurrence only. Needs an invitation to what is answered for. Answers with the event.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        event: { ...eventId, description: "The event. With ics, left out for an event made here: its UID names it." },
        recurrenceId: { type: "string", description: "One occurrence, by the start its rule gave it. Left out: the whole event." },
        response: responseValue,
        update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters, description: "Optional short prepared update for your attending agent when response is 'agent' (AGH-192)." },
        ics: { type: "string", maxLength: 200_000, description: "An iTIP REPLY as a mail program writes it, instead of event, recurrenceId and response." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["event", "response"],
      properties: { event: eventSchema, recurrenceId: { type: "string" }, response: responseValue },
    },
  },
  importEvents: {
    ...command, id: "calendar.event.import",
    acts: [{ act: "import", resource: "calendar.calendar", target: "calendar", reaches: ["people"] }],
    description: "Reads iCalendar text (RFC 5545) into a calendar the caller may write to. Each event keeps its kind of time, its zone, its rule, its exceptions and its UID; an event whose UID is there already is updated, never doubled. Answers with the events made and updated, and what of the source could not be kept as it was.",
    input: { type: "object", additionalProperties: false, required: ["ics"], properties: { calendar: { ...calendarId, description: "Left out: the caller's own." }, ics: { type: "string", maxLength: 2_000_000, description: "The iCalendar text." } } },
    output: {
      type: "object", additionalProperties: false, required: ["created", "updated", "differences"],
      properties: {
        created: { type: "array", items: { type: "string" } }, updated: { type: "array", items: { type: "string" } },
        differences: { type: "array", items: { type: "object", additionalProperties: false, required: ["uid", "code", "message"], properties: { uid: { type: "string" }, code: { type: "string" }, message: { type: "string" } } } },
      },
    },
  },
  exportEvents: {
    ...query, id: "calendar.event.export",
    acts: [{ act: "export", resource: "calendar.event" }],
    description: "Writes a calendar's events as iCalendar text (RFC 5545): dates as dates with their exclusive end, local times with their TZID, rules, exceptions, changed occurrences and what an imported event brought, as it came. Needs read access. Answers with the text and how many events it holds.",
    input: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId } },
    output: { type: "object", additionalProperties: false, required: ["ics", "events"], properties: { ics: { type: "string" }, events: { type: "integer" } } },
  },
  freeBusy: {
    ...query, id: "calendar.freebusy.query",
    acts: [{ act: "read_freebusy", resource: "calendar.calendar" }],
    description: "Says when people or calendars are busy between two instants, without any detail of what they are busy with: merged busy intervals, and for a person their working hours with the version of the calendar they come from. A calendar not shared with the caller, at least for free and busy, is answered as unavailable.",
    input: {
      type: "object", additionalProperties: false, required: ["from", "to"],
      properties: {
        people: { type: "array", maxItems: 50, items: personId, description: "Members, for their own calendars." },
        calendars: { type: "array", maxItems: 50, items: calendarId }, ...range,
        timeZone: { ...timeZoneSchema, description: "Whose days all-day events are placed in. Left out: the caller's own." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["from", "to", "calendars"],
      properties: {
        from: instantSchema, to: instantSchema,
        calendars: {
          type: "array", items: {
            type: "object", additionalProperties: false, required: ["calendar"],
            properties: {
              calendar: calendarId, person: { type: "string" },
              busy: { type: "array", items: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: instantSchema, end: instantSchema } } },
              workingHours: {
                type: "object", additionalProperties: false, required: ["calendar", "version", "timeZone", "workingDays", "hours"], description: "The person's own working hours, with the version they are read at.",
                properties: { calendar: { type: "string" }, version: { type: "integer" }, timeZone: timeZoneSchema, workingDays: { type: "array", items: { type: "integer" } }, hours: { type: "array", items: { type: "object" } } },
              },
              workingLocations: {
                type: "array", description: "The person's resolved per-day working locations in the queried window, when enabled.",
                items: {
                  type: "object", additionalProperties: false, required: ["date", "kind", "source"],
                  properties: {
                    date: plainDateSchema, kind: { type: "string", enum: ["office", "home", "building", "custom"] },
                    buildingId: { type: "string" }, buildingName: { type: "string" }, label: { type: "string" },
                    source: { type: "string", enum: ["override", "weekly"] },
                  },
                },
              },
              error: { type: "string", enum: ["unavailable"], description: "The calendar does not exist or is not shared with the caller." },
            },
          },
        },
      },
    },
  },
  listAccess: {
    ...query, id: "calendar.access.list",
    acts: [{ act: "read", resource: "calendar.calendar", target: "calendar" }],
    description: "Lists whom a calendar is shared with and how far (freeBusy, read, write or manage), and what every member of the organization sees of it. Needs manage access to the calendar.",
    input: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId } },
    output: accessListSchema,
  },
  share: {
    ...command, id: "calendar.access.share",
    acts: [{ act: "share", resource: "calendar.calendar", target: "calendar", reaches: ["people"] }],
    description: "Shares a calendar with a person or a group of the organization: freeBusy shows only when it is busy, read every event's details, write lets them change events, manage also lets them share it. A second share changes the level. Needs manage access. Answers with whom it is shared with.",
    input: { type: "object", additionalProperties: false, required: ["calendar", "subject", "level"], properties: { calendar: calendarId, subject: subjectSchema, level } },
    output: accessListSchema,
  },
  unshare: {
    ...command, id: "calendar.access.remove",
    acts: [{ act: "revoke", resource: "calendar.calendar", target: "calendar" }],
    description: "Stops sharing a calendar with a person or a group of the organization, at every level. Needs manage access, or it is the caller's own access. Answers with whom it is shared with now.",
    input: { type: "object", additionalProperties: false, required: ["calendar", "subject"], properties: { calendar: calendarId, subject: subjectSchema } },
    output: accessListSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

const calendarResource = "calendar.calendar";
export const reminderResource = "calendar.reminders";
const changedCalendar = (type: string, description: string): EventDefinition => ({
  type, version: 1, resource: calendarResource, description,
  data: { type: "object", additionalProperties: false, required: ["calendar"], properties: { calendar: calendarId, version: { type: "integer" }, fields: { type: "array", items: { type: "string" }, description: "The fields that changed." } } },
});
const changedEvent = (type: string, description: string): EventDefinition => ({
  type, version: 1, resource: calendarResource, description,
  data: {
    type: "object", additionalProperties: false, required: ["calendar", "event"],
    properties: {
      calendar: calendarId, event: eventId, version: { type: "integer" }, scope: { type: "string", enum: ["all", "this", "following"] },
      recurrenceId: { type: "string", description: "The occurrence changed, for this and following." }, fields: { type: "array", items: { type: "string" }, description: "The fields that changed." },
      imported: { type: "boolean", description: "It came from iCalendar." },
    },
  },
});

export const calendarEvents = {
  mention: mentionCreatedEvent("calendar", "calendar.event", "An invited workspace member was mentioned in the event description. Delivery waits for the organization's mention delay."),
  unmention: mentionRemovedEvent("calendar", "calendar.event", "The description no longer mentions this guest, the guest was removed, or the event was deleted. Cancel any pending alert."),
  reminderChanged: {
    type: "calendar.reminder.changed", version: 1, resource: reminderResource, audience: "actor", flowSubjectRead: true,
    description: "Your private reminder for a Calendar event was enabled, updated or disabled. Read its current lead with calendar.event.get while you can read the event.",
    data: { type: "object", additionalProperties: false, required: ["event", "change"], properties: {
      event: eventId, change: { type: "string", enum: ["enabled", "updated", "disabled"] },
    } },
  },
  occurrenceDue: calendarOccurrenceDue,
  calendarCreated: changedCalendar("calendar.calendar.created", "A person made a new calendar of their own."),
  calendarUpdated: changedCalendar("calendar.calendar.updated", "A calendar's name, description, color, time zone or what the organization sees of it changed."),
  calendarDeleted: changedCalendar("calendar.calendar.deleted", "A calendar was deleted, with its events."),
  eventCreated: changedEvent("calendar.event.created", "An event was made in a calendar, by a person, a program or an import."),
  eventUpdated: changedEvent("calendar.event.updated", "An event, one of its occurrences, or its following occurrences changed."),
  eventDeleted: changedEvent("calendar.event.deleted", "An event, or one or more of its occurrences, was deleted."),
  eventResponded: {
    type: "calendar.event.responded", version: 1, resource: calendarResource, description: "An invitee answered an invitation, for the whole event or for one occurrence.",
    data: {
      type: "object", additionalProperties: false, required: ["calendar", "event", "person", "response"],
      properties: { calendar: calendarId, event: eventId, person: { type: "string" }, recurrenceId: { type: "string", description: "The occurrence answered for; absent, the whole event." }, response: responseValue },
    },
  },
  accessChanged: {
    type: "calendar.access.changed", version: 1, resource: calendarResource, description: "A calendar was shared with someone, at another level, or no longer.",
    data: {
      type: "object", additionalProperties: false, required: ["calendar", "subject"],
      properties: { calendar: calendarId, subject: { type: "object", description: "Whom: kind user or group, with its id." }, level: { ...level, description: "The level now; absent when it is no longer shared with them." } },
    },
  },
  subscriptionChanged: {
    type: "calendar.subscription.changed", version: 1, resource: calendarResource, description: "A workspace member subscribed to or unsubscribed from a shared team or organization calendar.",
    data: {
      type: "object", additionalProperties: false, required: ["calendar", "person", "subscribed"],
      properties: { calendar: calendarId, person: { type: "string" }, subscribed: { type: "boolean" } },
    },
  },
} satisfies Record<string, EventDefinition>;
