import type { GuestPermissions } from "@open-workspace/calendar-contracts/event";
import type { DescriptionLine } from "@open-workspace/calendar-contracts/booking";
import { callCapability, capabilityAvailability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type {
  OccurrenceTimeChoice,
  OccurrenceTimeConflict,
  CalendarExternalAccountView,
  CalendarProviderAbilities,
  CalendarProviderCatalogEntry,
  CalendarProviderConnectionView,
  ExternalCalendarProviderKind,
  ExternalWriteOutcome,
} from "@open-workspace/calendar-contracts/coexistence";
import { routes } from "@open-workspace/core/api";

export type {
  CalendarExternalAccountView,
  CalendarProviderAbilities,
  CalendarProviderCatalogEntry,
  CalendarProviderConnectionView,
  ExternalCalendarProviderKind,
  ExternalWriteOutcome,
};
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
export type CalendarKind = "personal" | "team";
export type EventKind = "default" | "outOfOffice" | "focusTime";
export type ResourceKind = "room" | "equipment";
export type WorkLocationKind = "office" | "home" | "building" | "custom";

export interface BuildingView {
  id: string; name: string; description?: string; floors: string[]; address?: string; version: number; createdAt: Instant; updatedAt: Instant;
}
export interface ResourceView {
  id: string; kind: ResourceKind; name: string; buildingId?: string; buildingName?: string; floor?: string; capacity?: number;
  features: string[]; description?: string; active: boolean; available?: boolean; version: number; createdAt: Instant; updatedAt: Instant;
}
export interface EventResourceView {
  id: string; name: string; kind: ResourceKind; buildingName?: string; floor?: string; capacity?: number; status: "accepted" | "declined";
}
export interface ResolvedWorkLocation {
  date: string; kind: WorkLocationKind; buildingId?: string; buildingName?: string; label?: string; source: "override" | "weekly";
}
export interface WeeklyWorkLocation {
  weekday: number; kind: WorkLocationKind; buildingId?: string; buildingName?: string; label?: string;
}
export interface TimeInsightsView {
  from: Instant; to: Instant; timeZone: TimeZoneId;
  totalMeetingMinutes: number; totalMeetingHours: number; workingHoursMinutes: number; meetingSharePercent: number;
  breakdown: { oneOnOneMinutes: number; groupMeetingMinutes: number; soloMinutes: number; focusTimeMinutes: number; outOfOfficeMinutes: number };
  busiestDay?: { date: string; meetingMinutes: number };
  daily: { date: string; meetingMinutes: number; focusMinutes: number; eventCount: number }[];
  topCollaborators: { id: string; name: string; minutes: number; eventCount: number }[];
  target?: { weeklyHours: number; actualWeeklyHours: number; status: "under" | "at" | "over" };
}
export interface MailPreferenceView { enabled: boolean; organizationEnabled: boolean; locked: boolean; importedCount: number }
export interface MailSyncResult {
  scannedMessages: number; skippedExisting: number;
  created: { eventId: string; title: string; category: string; mailbox: string; messageId: string; start: string }[];
}
export interface AiScheduleSuggestion {
  start: Instant; end: Instant; reason: string;
  room?: { id: string; name: string; buildingName?: string; floor?: string; capacity?: number };
  workLocations?: { kind: string; count: number }[];
}
export interface AiScheduleResult {
  state: "suggested" | "noCommonTime" | "unavailable";
  draft?: { title?: string; durationMinutes: number; description?: string };
  suggestions: AiScheduleSuggestion[];
}
export interface GroupSummary { id: string; name: string }

export interface CalendarView {
  id: string; name: string; description?: string; color: string; timeZone?: TimeZoneId; primary: boolean; kind?: CalendarKind; subscribed?: boolean;
  owner: { id: string; name?: string }; access: AccessLevel; organization: "none" | "freeBusy" | "read"; version: number; remindersAvailable?: true; defaultReminderMinutes?: number; defaultConferencing?: true;
}
export interface Occurrence {
  id: string; event: string; calendar: string; recurrenceId: string; time: EventTime; start: Instant; end: Instant; title: string; location?: string; conferenceUrl?: string;
  eventKind?: EventKind; resources?: EventResourceView[];
  busy: boolean; visibility: Visibility; recurring: boolean; color: string; canEdit: boolean; changed?: true; applied?: string; invited?: true; hidden?: true;
  /** What the caller answered for this occurrence, or for the whole event (G7). */
  response?: Response;
}
export interface EventView {
  guestPermissions?: GuestPermissions;
  color?: string; descriptionLines?: DescriptionLine[];
  id: string; calendar: string; uid: string; time: EventTime; recurrence?: string; exdates?: string[]; title: string; description?: string; location?: string;
  eventKind?: EventKind; autoDecline?: boolean; declineMessage?: string; resources?: EventResourceView[];
  mailSource?: { mailbox: string; messageId: string; subject: string; category: string };
  attendees: { id: string; name?: string; picture?: string }[]; attachments: { type: string; id: string }[]; busy: boolean; visibility: Visibility; defaults?: string[];
  version: number; canEdit: boolean; invited?: true; hidden?: true; reminderMinutes?: number | null;
  /** G7: guests of one occurrence only, and what invitees answered (MA10 adds attending-agent badge & private update). */
  occurrences?: { recurrenceId: string; attendees: { id: string; name?: string; picture?: string }[]; excluded?: string[]; unanswered?: string[] }[];
  responses?: { person: string; recurrenceId?: string; response: Response; declineMessage?: string; agentName?: string; label?: string; update?: string }[];
  allowAttendingAgents?: boolean;
  conferenceUrl?: string;
  externalSync?: ExternalWriteOutcome;
}
export interface TimeInput { kind: EventTime["kind"]; start: string; end: string; timeZone?: TimeZoneId; dst?: DstPolicy }
export interface EventChanges {
  guestPermissions?: GuestPermissions;
  color?: string | null; descriptionLines?: DescriptionLine[];
  calendar?: string; title?: string; time?: TimeInput; recurrence?: string | null; description?: string; location?: string;
  eventKind?: EventKind; autoDecline?: boolean; declineMessage?: string; resources?: string[];
  attendees?: string[]; attachments?: { type: string; id: string }[]; busy?: boolean; visibility?: Visibility; reminderMinutes?: number | null;
  writeToExternal?: boolean; externalAccountId?: string;
}
export interface BusyAnswer {
  calendar: string; person?: string; busy?: { start: Instant; end: Instant }[]; error?: "unavailable";
  workingHours?: { calendar: string; version: number; timeZone: TimeZoneId; workingDays: number[]; hours: { start: string; end: string }[] };
  workingLocations?: ResolvedWorkLocation[];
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
  declare readonly detail?: { kind?: "skipped" | "repeated"; choices?: string[] };
  constructor(code: string, message: string, detail?: CalendarRefusal["detail"]) { super(code, message, { detail }); }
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
  createCalendar: (input: string | { name: string; description?: string; kind?: CalendarKind; organization?: CalendarView["organization"]; members?: { subject: { kind: "user" | "group"; id: string }; level: AccessLevel }[] }) =>
    callCapability<CalendarView>("calendar.calendar.create", typeof input === "string" ? { name: input } : input),
  discoverCalendars: (input: { query?: string; kind?: CalendarKind } = {}) =>
    callCapability<{ calendars: CalendarView[] }>("calendar.calendar.discover", input).then((a) => a.calendars),
  subscribeCalendar: (calendar: string) => callCapability<{ calendar: CalendarView; subscribed: boolean }>("calendar.calendar.subscribe", { calendar }),
  unsubscribeCalendar: (calendar: string) => callCapability<{ calendar: string; subscribed: boolean }>("calendar.calendar.unsubscribe", { calendar }),
  updateCalendar: (input: { calendar: string; expectedVersion: number; name?: string; color?: string; organization?: CalendarView["organization"] }) =>
    callCapability<CalendarView>("calendar.calendar.update", input),
  deleteCalendar: (calendar: string) => callCapability<{ deleted: boolean }>("calendar.calendar.delete", { calendar }),
  events: (input: { calendars?: string[]; from: Instant; to: Instant; timeZone: TimeZoneId; search?: { words?: string; without?: string; location?: string; person?: string } }) =>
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
  buildings: () => callCapability<{ buildings: BuildingView[] }>("calendar.building.list").then((a) => a.buildings),
  createBuilding: (input: { name: string; description?: string; floors?: string[]; address?: string }) => callCapability<BuildingView>("calendar.building.create", input),
  updateBuilding: (input: { id: string; expectedVersion: number; name?: string; description?: string; floors?: string[]; address?: string }) => callCapability<BuildingView>("calendar.building.update", input),
  deleteBuilding: (id: string) => callCapability<{ deleted: boolean }>("calendar.building.delete", { id }),
  resources: (input: { kind?: ResourceKind; buildingId?: string; minCapacity?: number; feature?: string; includeInactive?: boolean; from?: Instant; to?: Instant; excludeEventId?: string } = {}) =>
    callCapability<{ resources: ResourceView[] }>("calendar.resource.list", input).then((a) => a.resources),
  createResource: (input: { kind: ResourceKind; name: string; buildingId?: string; floor?: string; capacity?: number; features?: string[]; description?: string; active?: boolean }) =>
    callCapability<ResourceView>("calendar.resource.create", input),
  updateResource: (input: { id: string; expectedVersion: number; kind?: ResourceKind; name?: string; buildingId?: string | null; floor?: string | null; capacity?: number | null; features?: string[]; description?: string | null; active?: boolean }) =>
    callCapability<ResourceView>("calendar.resource.update", input),
  deleteResource: (id: string) => callCapability<{ deleted: boolean }>("calendar.resource.delete", { id }),
  workLocations: (input: { from: string; to: string; people?: string[] }) =>
    callCapability<{ enabled: boolean; people: { person: string; locations: ResolvedWorkLocation[] }[]; weekly: WeeklyWorkLocation[] }>("calendar.worklocation.list", input),
  setWorkLocation: (input: { date?: string; weekdays?: number[]; kind: WorkLocationKind; buildingId?: string; label?: string }) =>
    callCapability<{ saved: string[]; kind: WorkLocationKind }>("calendar.worklocation.set", input),
  clearWorkLocation: (input: { date?: string; weekdays?: number[] }) =>
    callCapability<{ cleared: string[] }>("calendar.worklocation.clear", input),
  insights: (input: { from: Instant; to: Instant; timeZone?: TimeZoneId; targetMeetingHoursPerWeek?: number }) =>
    callCapability<TimeInsightsView>("calendar.insights.get", input),
  mailPreference: () => callCapability<MailPreferenceView>("calendar.mail.preference.get"),
  setMailPreference: (enabled: boolean) => callCapability<{ enabled: boolean; locked: boolean }>("calendar.mail.preference.set", { enabled }),
  syncMail: (input: { mailbox?: string; message?: string; limit?: number; timeZone?: TimeZoneId } = {}) =>
    callCapability<MailSyncResult>("calendar.mail.sync", input),
  aiSchedule: (input: {
    prompt?: string; attendees?: string[]; date?: string; days?: number; timeZone: TimeZoneId; durationMinutes?: number;
    preferredStart?: string; maxSuggestions?: number; needRoom?: boolean; minCapacity?: number; requiredFeatures?: string[]; excludeEventId?: string;
  }) => callCapability<AiScheduleResult>("calendar.ai.schedule", input),
  providers: (input: { kind?: ExternalCalendarProviderKind; includeDisabled?: boolean } = {}) =>
    callCapability<{ googleRedirectUri?: string; providers: CalendarProviderCatalogEntry[]; connections: CalendarProviderConnectionView[] }>("calendar.provider.list", input),
  createProvider: (input: {
    kind: ExternalCalendarProviderKind; displayName: string; endpointUrl?: string; clientId?: string; clientSecret?: string;
    abilities?: Partial<CalendarProviderAbilities>; orgWriteAllowed?: boolean; enabled?: boolean;
  }) => callCapability<CalendarProviderConnectionView>("calendar.provider.create", input),
  updateProvider: (input: {
    id: string; displayName?: string; endpointUrl?: string | null; clientId?: string | null; clientSecret?: string | null;
    abilities?: Partial<CalendarProviderAbilities>; orgWriteAllowed?: boolean; enabled?: boolean;
  }) => callCapability<CalendarProviderConnectionView>("calendar.provider.update", input),
  deleteProvider: (id: string) => callCapability<{ id: string; deleted: boolean }>("calendar.provider.delete", { id }),
  googleCalendars: (accountId: string) => callCapability<{ id: string; name: string }[]>("calendar.google.list", { accountId }),
  occurrenceConflict: (event: string, recurrenceId: string) => callCapability<Partial<OccurrenceTimeConflict>>("calendar.conflict.get", { event, recurrenceId }),
  resolveOccurrence: (input: OccurrenceTimeChoice & { accountId: string }) => callCapability<{ changed: number }>("calendar.conflict.resolve", input),
  syncMeetings: (accountId: string, enabled?: boolean, calendarId?: string) => callCapability<{ changed: number }>("calendar.google.sync", { accountId, enabled, calendarId }),
  authorizeGoogle: (connectionId: string, write: boolean, accountId?: string) =>
    callCapability<{ url: string }>("calendar.google.authorize", { connectionId, write, accountId }),
  externalAccounts: () =>
    callCapability<{ accounts: CalendarExternalAccountView[] }>("calendar.externalAccount.list").then((a) => a.accounts),
  connectExternalAccount: (input: {
    connectionId: string; externalAccountLabel: string; accessToken?: string; username?: string; password?: string;
    userWriteEnabled?: boolean; verify?: boolean; syncNow?: boolean;
  }) => callCapability<CalendarExternalAccountView>("calendar.externalAccount.connect", input),
  updateExternalAccount: (input: {
    id: string; externalAccountLabel?: string; accessToken?: string; username?: string; password?: string;
    userWriteEnabled?: boolean; status?: "connected" | "disabled";
  }) => callCapability<CalendarExternalAccountView>("calendar.externalAccount.update", input),
  disconnectExternalAccount: (id: string) =>
    callCapability<{ id: string; disconnected: boolean }>("calendar.externalAccount.disconnect", { id }),
  syncExternalAccount: (input: { accountId?: string; from?: Instant; to?: Instant } = {}) =>
    callCapability<{ synced: { accountId: string; connectionId: string; provider: ExternalCalendarProviderKind; spanCount: number; syncedAt: Instant; expiresAt: Instant }[] }>("calendar.externalAccount.sync", input),
  writeExternalEvent: (input: {
    accountId?: string; eventId?: string; title?: string; start?: Instant; end?: Instant;
    timeZone?: TimeZoneId; description?: string; location?: string; attendees?: string[];
  }) => callCapability<{ written: boolean; accountId: string; connectionId: string; provider: ExternalCalendarProviderKind; externalEventId: string; uid?: string }>("calendar.external.write", input),
};

/** The shared client batches these reads and scopes its cache to the signed-in user. */
export async function eventCapabilities() {
  const capability = (id: string) => capabilityAvailability(id, { refresh: true }).then(result => result?.state === "ready", () => false);
  const [meet, createMeeting, drive, docs, suggest] = await Promise.all([
    capability("meet.session.create"), capability("meet.meeting.create"), capability("drive.file.list"),
    capability("office.document.create"), capability("calendar.ai.schedule"),
  ]);
  return { meet, createMeeting, drive, docs, suggest };
}

let directory: Promise<Member[]> | undefined;
/** The organization's active members, for guests and for whose free and busy to show; read once per page. */
export const members = () => directory ??= callCapability<Member[]>("organization.member.list").then(
  (found) => found.filter((member) => member.state === "active"), () => { directory = undefined; return []; });
export const shareGroups = () => callCapability<ShareGroup[]>("organization.group.list").catch(() => [] as ShareGroup[]);
export const shareAudiences = () => callCapability<ShareAudience[]>("organization.audience.list").catch(() => [] as ShareAudience[]);

let groupDirectory: Promise<GroupSummary[]> | undefined;
/** The organization's groups, for sharing team calendars with groups. */
export const groups = () => groupDirectory ??= callCapability<GroupSummary[]>("organization.group.list").catch(() => { groupDirectory = undefined; return []; });
