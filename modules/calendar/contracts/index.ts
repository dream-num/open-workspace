import type { JsonSchema } from "@open-workspace/core/capability";
import {
  dstPolicySchema, instantSchema, localDateTimeSchema, plainDateSchema, timeZoneSchema,
  type DstPolicy, type Instant, type LocalDateTime, type PlainDate, type TimeZoneId,
} from "@open-workspace/core/localization";

/*
 * The calendar's contracts (L1, COM-07; G4): what the page, programs and the server say to each other about
 * calendars, events, free and busy. Times keep their types (GLB-027): an all-day event is plain dates with an
 * exclusive end, never midnight somewhere (GLB-029); a timed event is a local start and end in its own zone, with
 * the instants they resolve to now (GLB-028), and a repeating one keeps its rule on local time (GLB-031).
 */

/**
 * What someone may do with a calendar, lowest first, as Google Calendar names them: see only when it is busy, see
 * every detail, make changes to events, make changes and manage sharing, own it (COM-07: free and busy, details
 * and read-only are three different answers).
 */
export const accessLevels = ["none", "freeBusy", "details", "edit", "manage", "owner"] as const;
export type AccessLevel = (typeof accessLevels)[number];
export const atLeastAccess = (level: AccessLevel | undefined, needed: AccessLevel) => accessLevels.indexOf(level ?? "none") >= accessLevels.indexOf(needed);
/** What the members of the organization see of a calendar unless they have more. */
export const organizationAccessLevels = ["none", "freeBusy", "details"] as const;
export type OrganizationAccess = (typeof organizationAccessLevels)[number];
/** What can be given to a person or a group. */
export const sharedAccessLevels = ["freeBusy", "details", "edit", "manage"] as const;
export type SharedAccess = (typeof sharedAccessLevels)[number];

/** Google Calendar's eleven colors of events and calendars, by the names it gives them. */
export const calendarColors = [
  ["tomato", "#d50000"], ["flamingo", "#e67c73"], ["tangerine", "#f4511e"], ["banana", "#f6bf26"], ["sage", "#33b679"], ["basil", "#0b8043"],
  ["peacock", "#039be5"], ["blueberry", "#3f51b5"], ["lavender", "#7986cb"], ["grape", "#8e24aa"], ["graphite", "#616161"],
] as const;
export const DEFAULT_CALENDAR_COLOR = "#039be5";

export interface CalendarSummary {
  id: string;
  name: string;
  description?: string;
  /** The caller's color for it: their own choice, else the calendar's. */
  color: string;
  /** The calendar's own zone, fixed when it was made (GLB-015). */
  timeZone: TimeZoneId;
  owner: { id: string; name: string };
  /** A person's first calendar, made for them and named after them; it cannot be deleted. */
  primary: boolean;
  /** What the caller may do with it. */
  access: AccessLevel;
  organizationAccess: OrganizationAccess;
  /** Whether its events are drawn in the caller's grid. */
  shown: boolean;
  version: number;
}

export type Response = "needsAction" | "accepted" | "declined" | "tentative";
export interface Attendee {
  id: string;
  name: string;
  email?: string;
  response: Response;
  organizer?: boolean;
  optional?: boolean;
}
/** A file attached to an event. Being invited never gives access to it: the guest's own access decides (COM-07, AT-36). */
export interface Attachment { type: "drive.file"; id: string; name: string }

export interface Recurrence {
  /** An RFC 5545 RRULE value without `DTSTART`, such as `FREQ=WEEKLY;BYDAY=FR`, on the event's local time. */
  rule: string;
  /** Starts taken out, of the same type as the event's start. */
  exdates?: string[];
  /** Starts added. */
  rdates?: string[];
}

export interface CalendarEvent {
  /** The event's id; an occurrence of a series is `<series>_<its local start in basic form>`. */
  id: string;
  /** The series an occurrence belongs to. */
  seriesId?: string;
  /** An occurrence's original local start (a date when all day): its identity, which does not move with the zone's rules. */
  recurrenceId?: string;
  calendar: string;
  title: string;
  description?: string;
  location?: string;
  allDay: boolean;
  /** A plain date when all day, a local date and time otherwise. */
  start: PlainDate | LocalDateTime;
  /** The day after the last one when all day (exclusive, as iCalendar has it); a local date and time otherwise. */
  end: PlainDate | LocalDateTime;
  /** The zone of a timed event's start and end: the organizer's when it was made, unless they chose another. */
  timeZone?: TimeZoneId;
  startInstant?: Instant;
  endInstant?: Instant;
  recurrence?: Recurrence;
  /** What a local time that is skipped or repeated in the zone stands for. */
  dst: DstPolicy;
  transparency: "busy" | "free";
  visibility: "default" | "public" | "private";
  color?: string;
  organizer: { id: string; name: string };
  attendees: Attendee[];
  attachments: Attachment[];
  /** Set when the caller sees only that the time is taken: a private event on a calendar they may only read. */
  restricted?: true;
  /** What the caller may do: change it (with its calendar's `edit`), or answer it as a guest. */
  canEdit: boolean;
  myResponse?: Response;
  version: number;
  /** The time zone database version its instants were worked out with (GLB-034). */
  timeZoneRules?: string;
  /** Where it came from when imported, and what of the source could not be kept. */
  source?: { uid: string; lost?: string[] };
  createdAt: Instant;
  updatedAt: Instant;
}

/** One person's busy time, and nothing else (AT-36). */
export interface FreeBusy {
  person: { id: string; name: string };
  /** Whether the caller may see this person's free and busy time at all. */
  visible: boolean;
  busy: { start: Instant; end: Instant }[];
}

/** Who has access to a calendar beside its owner. */
export interface CalendarShare { subject: { kind: "user" | "group"; id: string; name?: string }; access: SharedAccess }

/** How an occurrence of a series is changed: this one, this and the following ones, or all of them. */
export type EditScope = "this" | "following" | "all";

/** The id of an occurrence of a series. */
export const occurrenceId = (series: string, recurrenceId: string) => `${series}_${recurrenceId.replace(/[-:]/g, "")}`;

/* Schemas, for the capabilities' inputs and outputs. */

const accessSchema = { type: "string", enum: [...accessLevels] };
export const calendarSummarySchema: JsonSchema = {
  type: "object", required: ["id", "name", "color", "timeZone", "owner", "primary", "access", "organizationAccess", "shown", "version"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, description: { type: "string" }, color: { type: "string" }, timeZone: timeZoneSchema,
    owner: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    primary: { type: "boolean" }, access: { ...accessSchema, description: "What the caller may do: freeBusy, details, edit, manage or owner." },
    organizationAccess: { type: "string", enum: [...organizationAccessLevels] }, shown: { type: "boolean" }, version: { type: "integer" },
  },
};
const responseSchema = { type: "string", enum: ["needsAction", "accepted", "declined", "tentative"] };
export const attendeeSchema: JsonSchema = {
  type: "object", required: ["id", "name", "response"],
  properties: { id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, response: responseSchema, organizer: { type: "boolean" }, optional: { type: "boolean" } },
};
export const attachmentSchema: JsonSchema = {
  type: "object", required: ["type", "id", "name"], additionalProperties: false,
  properties: { type: { const: "drive.file" }, id: { type: "string" }, name: { type: "string" } },
};
export const recurrenceSchema: JsonSchema = {
  type: "object", required: ["rule"], additionalProperties: false,
  properties: {
    rule: { type: "string", maxLength: 1024, description: "An RRULE value on the event's local time, such as FREQ=WEEKLY;BYDAY=FR." },
    exdates: { type: "array", items: { type: "string" }, description: "Starts taken out, of the same type as the start." },
    rdates: { type: "array", items: { type: "string" }, description: "Starts added, of the same type as the start." },
  },
};
const dateOrLocal = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2})?)?$" };
export const calendarEventSchema: JsonSchema = {
  type: "object",
  required: ["id", "calendar", "title", "allDay", "start", "end", "dst", "transparency", "visibility", "organizer", "attendees", "attachments", "canEdit", "version", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" }, seriesId: { type: "string" }, recurrenceId: { type: "string" }, calendar: { type: "string" },
    title: { type: "string" }, description: { type: "string" }, location: { type: "string" }, allDay: { type: "boolean" },
    start: { ...dateOrLocal, description: "A date (YYYY-MM-DD) when all day, a local date and time otherwise." },
    end: { ...dateOrLocal, description: "The day after the last one when all day; a local date and time otherwise." },
    timeZone: timeZoneSchema, startInstant: instantSchema, endInstant: instantSchema, recurrence: recurrenceSchema, dst: dstPolicySchema,
    transparency: { type: "string", enum: ["busy", "free"] }, visibility: { type: "string", enum: ["default", "public", "private"] }, color: { type: "string" },
    organizer: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    attendees: { type: "array", items: attendeeSchema }, attachments: { type: "array", items: attachmentSchema },
    restricted: { const: true, description: "The caller sees only that the time is taken." }, canEdit: { type: "boolean" }, myResponse: responseSchema,
    version: { type: "integer" }, timeZoneRules: { type: "string" },
    source: { type: "object", required: ["uid"], properties: { uid: { type: "string" }, lost: { type: "array", items: { type: "string" } } } },
    createdAt: instantSchema, updatedAt: instantSchema,
  },
};
export const freeBusySchema: JsonSchema = {
  type: "object", required: ["person", "visible", "busy"],
  properties: {
    person: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    visible: { type: "boolean", description: "Whether the caller may see this person's free and busy time." },
    busy: { type: "array", items: { type: "object", required: ["start", "end"], additionalProperties: false, properties: { start: instantSchema, end: instantSchema } } },
  },
};
export const calendarShareSchema: JsonSchema = {
  type: "object", required: ["subject", "access"],
  properties: {
    subject: { type: "object", required: ["kind", "id"], properties: { kind: { type: "string", enum: ["user", "group"] }, id: { type: "string" }, name: { type: "string" } } },
    access: { type: "string", enum: [...sharedAccessLevels] },
  },
};
export { localDateTimeSchema, plainDateSchema };
