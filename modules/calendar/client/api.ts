import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { routes } from "@open-workspace/core/api";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import type { DstPolicy, Instant, TimeZoneId } from "@open-workspace/core/localization";
import type { EventTime } from "@open-workspace/intl/recurrence";

/*
 * What the Calendar app asks the server: the calendar module's capabilities, the same programs call (L1). The shapes
 * below are what those capabilities answer, as their schemas in modules/calendar/server/definitions.ts say; they move
 * into the module's contracts once a second side needs them (L2's to-dos).
 */

export type AccessLevel = "freeBusy" | "read" | "write" | "manage";
export type Visibility = "default" | "public" | "private";
export type Scope = "all" | "this" | "following";
/** How an invitee answered: going, not going, maybe, or sending their personal agent (MA10; AGH-190). */
export type Response = "accepted" | "declined" | "tentative" | "agent";

export interface CalendarView {
  id: string; name: string; description?: string; color: string; timeZone?: TimeZoneId; primary: boolean;
  owner: { id: string; name?: string }; access: AccessLevel; organization: "none" | "freeBusy" | "read"; version: number; remindersAvailable?: true; defaultConferencing?: true;
}
export interface Occurrence {
  id: string; event: string; calendar: string; recurrenceId: string; time: EventTime; start: Instant; end: Instant; title: string; location?: string;
  busy: boolean; visibility: Visibility; recurring: boolean; color: string; canEdit: boolean; changed?: true; applied?: string; invited?: true; hidden?: true;
  /** What the caller answered for this occurrence, or for the whole event (G7). */
  response?: Response;
}
export interface EventView {
  id: string; calendar: string; uid: string; time: EventTime; recurrence?: string; exdates?: string[]; title: string; description?: string; location?: string;
  attendees: { id: string; name?: string }[]; attachments: { type: string; id: string }[]; busy: boolean; visibility: Visibility; defaults?: string[];
  version: number; canEdit: boolean; invited?: true; hidden?: true; reminderMinutes?: number | null;
  /** G7: guests of one occurrence only, and what invitees answered (MA10 adds attending-agent badge & private update). */
  occurrences?: { recurrenceId: string; attendees: { id: string; name?: string }[] }[];
  responses?: { person: string; recurrenceId?: string; response: Response; agentName?: string; label?: string; update?: string }[];
  allowAttendingAgents?: boolean;
}
export interface TimeInput { kind: EventTime["kind"]; start: string; end: string; timeZone?: TimeZoneId; dst?: DstPolicy }
export interface EventChanges {
  calendar?: string; title?: string; time?: TimeInput; recurrence?: string | null; description?: string; location?: string;
  attendees?: string[]; attachments?: { type: string; id: string }[]; busy?: boolean; visibility?: Visibility; reminderMinutes?: number | null;
}
export interface BusyAnswer {
  calendar: string; person?: string; busy?: { start: Instant; end: Instant }[]; error?: "unavailable";
  workingHours?: { calendar: string; version: number; timeZone: TimeZoneId; workingDays: number[]; hours: { start: string; end: string }[] };
}
export type CalendarShareSubject = { kind: "user" | "group" | typeof TARGET_AUDIENCE_SUBJECT; id: string };
export interface AccessList {
  calendar: string; owner: { id: string; name?: string }; organization: CalendarView["organization"];
  entries: { subject: CalendarShareSubject; level: AccessLevel; name?: string }[];
}
export interface Member { userId: string; name: string; email?: string; role: string; state: string }
export interface ShareGroup { id: string; name: string; email?: string }
export interface ShareAudience { id: string; name: string; description?: string }

/** A refusal with what the server said beside its reason: for a time the clocks skip or repeat, the choices. */
export class CalendarRefusal extends CapabilityRefusal {
  readonly detail?: { kind?: "skipped" | "repeated"; choices?: string[] };
  constructor(code: string, message: string, detail?: CalendarRefusal["detail"]) {
    super(code, message);
    if (detail) this.detail = detail;
  }
}
/** Calls a capability as callCapability does, by its id, keeping the refusal's detail, which the event dialog shows as choices (GLB-030). */
export async function capability<T>(id: string, input: object): Promise<T> {
  const response = await fetch(routes.capability(id), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), cache: "no-store" });
  const body = await response.json().catch(() => ({ code: "internal" }));
  if (!response.ok) throw new CalendarRefusal(body.code ?? "internal", body.message ?? response.statusText, typeof body.detail === "object" ? body.detail : undefined);
  return body as T;
}

export const calendarApi = {
  calendars: () => callCapability<CalendarView[]>("calendar.calendar.list"),
  createCalendar: (name: string) => callCapability<CalendarView>("calendar.calendar.create", { name }),
  updateCalendar: (input: { calendar: string; expectedVersion: number; name?: string; color?: string; organization?: CalendarView["organization"] }) =>
    callCapability<CalendarView>("calendar.calendar.update", input),
  deleteCalendar: (calendar: string) => callCapability<{ deleted: boolean }>("calendar.calendar.delete", { calendar }),
  events: (input: { calendars?: string[]; from: Instant; to: Instant; timeZone: TimeZoneId }) =>
    callCapability<{ occurrences: Occurrence[] }>("calendar.event.list", input).then((answer) => answer.occurrences),
  event: (event: string) => callCapability<EventView>("calendar.event.get", { event }),
  reminder: (event: string, minutes: number | null) => callCapability<{ minutes: number | null }>("calendar.reminder.set", { event, minutes }),
  create: (input: EventChanges & { time: TimeInput }) => capability<EventView>("calendar.event.create", input),
  update: (input: EventChanges & { event: string; expectedVersion: number; scope?: Scope; recurrenceId?: string }) =>
    capability<{ event: EventView; dropped?: string[] }>("calendar.event.update", input),
  remove: (input: { event: string; scope?: Scope; recurrenceId?: string }) => callCapability<{ deleted: boolean }>("calendar.event.delete", input),
  respond: (input: { event: string; recurrenceId?: string; response: Response; update?: string }) =>
    callCapability<{ response: Response; update?: string; agentName?: string; label?: string }>("calendar.event.respond", input),
  freeBusy: (input: { people?: string[]; calendars?: string[]; from: Instant; to: Instant; timeZone: TimeZoneId }) =>
    callCapability<{ calendars: BusyAnswer[] }>("calendar.freebusy.query", input).then((answer) => answer.calendars),
  access: (calendar: string) => callCapability<AccessList>("calendar.access.list", { calendar }),
  share: (calendar: string, subject: CalendarShareSubject, level: AccessLevel) => callCapability<AccessList>("calendar.access.share", { calendar, subject, level }),
  unshare: (calendar: string, subject: CalendarShareSubject) => callCapability<AccessList>("calendar.access.remove", { calendar, subject }),
};

let directory: Promise<Member[]> | undefined;
/** The organization's active members, for guests and for whose free and busy to show; read once per page. */
export const members = () => directory ??= callCapability<Member[]>("organization.member.list").then(
  (found) => found.filter((member) => member.state === "active"), () => { directory = undefined; return []; });
export const shareGroups = () => callCapability<ShareGroup[]>("organization.group.list").catch(() => [] as ShareGroup[]);
export const shareAudiences = () => callCapability<ShareAudience[]>("organization.audience.list").catch(() => [] as ShareAudience[]);
