import type { CalendarEvent, CalendarShare, CalendarSummary, EditScope, FreeBusy, OrganizationAccess, Recurrence, Response, SharedAccess } from "@open-workspace/calendar-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import type { DstPolicy, Instant, TimeZoneId } from "@open-workspace/core/localization";
import type { LocalTimeResolution } from "@open-workspace/core/time";

/*
 * The page calls the calendar's capabilities, the same ones programs call over HTTP, MCP and the command line
 * (AGF-001): nothing here is the page's own route.
 */

export interface Settings { defaultEventMinutes: number; organizationAccess: OrganizationAccess; timeZone: TimeZoneId; rules: string }
export interface Member { userId: string; name: string; email?: string; role: string; state: string }

export interface EventChanges {
  calendar?: string;
  title?: string;
  description?: string;
  location?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  timeZone?: TimeZoneId;
  recurrence?: Recurrence | null;
  attendees?: string[];
  transparency?: "busy" | "free";
  visibility?: "default" | "public" | "private";
  color?: string | null;
  dst?: DstPolicy;
}

export const calendars = () => callCapability<CalendarSummary[]>("calendar.calendar.list");
export const settings = () => callCapability<Settings>("calendar.settings.get");
export const listEvents = (input: { calendars: string[]; from: Instant; to: Instant; timeZone: TimeZoneId; query?: string }) => callCapability<CalendarEvent[]>("calendar.event.list", input);
export const getEvent = (id: string) => callCapability<CalendarEvent>("calendar.event.get", { id });
export const createEvent = (changes: EventChanges) => callCapability<CalendarEvent>("calendar.event.create", changes);
export const updateEvent = (id: string, changes: EventChanges, scope?: EditScope, expectedVersion?: number) =>
  callCapability<CalendarEvent>("calendar.event.update", { id, ...changes, ...(scope ? { scope } : {}), ...(expectedVersion ? { expectedVersion } : {}) });
export const deleteEvent = (id: string, scope?: EditScope) => callCapability("calendar.event.delete", { id, ...(scope ? { scope } : {}) });
export const respond = (id: string, response: Exclude<Response, "needsAction">, scope?: "this" | "all") => callCapability<CalendarEvent>("calendar.event.respond", { id, response, ...(scope ? { scope } : {}) });
export const freeBusy = (people: string[], from: Instant, to: Instant) => callCapability<FreeBusy[]>("calendar.freebusy.query", { people, from, to });
export const resolveTime = (local: string, timeZone: TimeZoneId) => callCapability<LocalTimeResolution>("calendar.time.resolve", { local, timeZone });
export const members = () => callCapability<Member[]>("organization.member.list");
export const addToList = (input: { calendar?: string; person?: string }) => callCapability<CalendarSummary>("calendar.list.add", input);
export const updateList = (calendar: string, changes: { shown?: boolean; color?: string }) => callCapability<CalendarSummary>("calendar.list.update", { calendar, ...changes });
export const removeFromList = (calendar: string) => callCapability("calendar.list.remove", { calendar });
export const createCalendar = (input: { name: string; description?: string; timeZone?: TimeZoneId }) => callCapability<CalendarSummary>("calendar.calendar.create", input);
export const updateCalendar = (id: string, changes: { name?: string; description?: string; color?: string; timeZone?: TimeZoneId; organizationAccess?: OrganizationAccess }) =>
  callCapability<CalendarSummary>("calendar.calendar.update", { id, ...changes });
export const deleteCalendar = (id: string) => callCapability("calendar.calendar.delete", { id });
export const shares = (id: string) => callCapability<CalendarShare[]>("calendar.calendar.access", { id });
export const share = (id: string, subject: { kind: "user" | "group"; id: string }, access: SharedAccess | "none") => callCapability<CalendarShare[]>("calendar.calendar.share", { id, subject, access });
export const importIcs = (calendar: string, ics: string) =>
  callCapability<{ created: string[]; updated: string[]; lost: { uid: string; lost: string[] }[]; skipped: { uid?: string; reason: string }[] }>("calendar.event.import", { calendar, ics });
export const exportIcs = (calendar: string) => callCapability<{ name: string; ics: string }>("calendar.event.export", { calendar });
