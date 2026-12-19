import type { ScheduleChange } from "@open-workspace/core/projects";
import type { GuestPermissions } from "@open-workspace/calendar-contracts/event";
import type { OccurrenceTimeChoice } from "@open-workspace/calendar-contracts/coexistence";
import type { GoogleChange, GoogleDate } from "./providers/google-meetings.ts";
import type { AppointmentSchedule, BookingAnswer, DescriptionLine } from "@open-workspace/calendar-contracts/booking";
import type { CalendarEventAgenda } from "@open-workspace/core/call-agenda";
import type { TimeZoneId } from "@open-workspace/core/localization";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import type { CalendarComponent, CalendarProperty } from "@open-workspace/intl/icalendar";
import type { EventSeries } from "@open-workspace/intl/recurrence";
import { token } from "@open-workspace/server-core/module";

/*
 * Where business calendars are kept (GLB-033). A calendar is the organization's; each time its rules are saved a
 * version is added and none is ever changed, so that a schedule or a deadline that names a version finds the rules
 * it was worked out with for good.
 */

/** Whose working time a calendar says: the organization's, one person's own hours, or a resource's, such as a room's. */
export type CalendarOwner = { kind: "organization" } | { kind: "person"; id: string } | { kind: "resource"; id: string };

export interface BusinessCalendarRecord {
  id: string;
  workspace: string;
  name: string;
  owner: CalendarOwner;
  /** Its newest version. */
  version: number;
  createdAt: number;
}

export interface BusinessCalendarVersion {
  calendar: string;
  workspace: string;
  version: number;
  rules: BusinessCalendarRules;
  savedAt: number;
  savedBy: { id: string; name: string };
  /** Why it was changed, in the words of whoever changed it. */
  note?: string;
}

/*
 * Calendars and their events, the workspace's own store (L1, decision 0029). An event is kept as its series: the
 * kind of time it is in, its own zone and policy, its rule and its exceptions (platform/intl, recurrence.ts), never
 * as a list of instants. `firstAt` and `lastAt` only bound where its occurrences can fall, so that a range is read
 * without reading every event: the occurrences themselves are worked out from the series each time.
 */

/** What every member of the organization sees of a calendar without its being shared with them. */
export type OrganizationAccess = "none" | "freeBusy" | "read";

export type CalendarKind = "personal" | "team";
export type EventKind = "default" | "outOfOffice" | "focusTime";
export type ResourceKind = "room" | "equipment";
export type ResourceBookingStatus = "accepted" | "declined";
export type WorkLocationKind = "office" | "home" | "building" | "custom";
export type MailEventCategory = "invite" | "flight" | "hotel" | "reservation" | "event";

export interface BuildingRecord {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  floors: string[];
  address?: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface ResourceRecord {
  id: string;
  workspace: string;
  kind: ResourceKind;
  name: string;
  buildingId?: string;
  floor?: string;
  capacity?: number;
  features: string[];
  description?: string;
  active: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface EventResourceBooking {
  resourceId: string;
  status: ResourceBookingStatus;
}

export interface WorkLocationRecord {
  workspace: string;
  person: string;
  /** Either a calendar date `YYYY-MM-DD` or a repeating weekday key `weekly:1`..`weekly:7` (ISO Monday=1). */
  date: string;
  kind: WorkLocationKind;
  buildingId?: string;
  label?: string;
  updatedAt: number;
}

export interface CalendarSubscriptionRecord {
  workspace: string;
  person: string;
  calendar: string;
  subscribedAt: number;
}

export interface MailImportRecord {
  workspace: string;
  person: string;
  sourceKey: string;
  mailbox: string;
  messageId: string;
  eventId?: string;
  category: MailEventCategory;
  importedAt: number;
}

export interface EventMailSource {
  mailbox: string;
  messageId: string;
  subject: string;
  category: MailEventCategory;
}

/** A chosen occurrence is durable before sending its conditional Google write. */
export interface GoogleTimeDecision extends OccurrenceTimeChoice {
  instanceId: string;
  etag: string;
  start: GoogleDate;
  end: GoogleDate;
}
export interface GoogleSeriesConflict {
  googleId: string;
  key: string;
  pending: GoogleChange[];
  decision?: GoogleTimeDecision;
}

export interface CalendarRecord {
  id: string;
  workspace: string;
  /** The person whose calendar it is. */
  owner: string;
  name: string;
  description?: string;
  /** The color its events are drawn in, as `#rrggbb`. */
  color: string;
  /** The zone it is kept in: what a new event in it starts in, and what its exports name. */
  timeZone?: TimeZoneId;
  /** A person's own calendar, made with them: it cannot be deleted. */
  primary: boolean;
  /** Personal calendar vs shared team calendar (BP34). */
  kind?: CalendarKind;
  /** Private mirror. Its selected outside calendar cannot change while the mirror is connected. */
  googleSync?: { accountId: string; label: string; enabled: boolean; cursor?: string; conflicts?: GoogleSeriesConflict[] };
  organization: OrganizationAccess;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface EventRecord {
  scheduleChanges?: ScheduleChange[];
  id: string;
  workspace: string;
  calendar: string;
  /** When it is and how it repeats, with its `uid`: the same wherever it goes, so an event that comes back is not doubled. */
  series: EventSeries;
  title: string;
  description?: string;
  location?: string;
  /** Special calendar entry kind: regular event, out-of-office block, or focus time (BP34). */
  eventKind?: EventKind;
  /** When true on outOfOffice or focusTime events, automatically declines overlapping invitations (BP34). */
  autoDecline?: boolean;
  /** Optional message explaining automatic decline on out-of-office or focus-time events (BP34). */
  declineMessage?: string;
  /** Booked conference rooms and equipment resources with their auto-accept/auto-decline status (BP34). */
  resources?: EventResourceBooking[];
  /** Provenance when the event was automatically extracted from Mail (BP34). */
  mailSource?: EventMailSource;
  /** Display-only outside identities never grant access to a workspace calendar. */
  googleMeeting?: {
    organizer: boolean; joinUrl?: string; guestsIncomplete?: boolean;
    guests: { email: string; name?: string; response: string; self?: boolean }[];
    instances?: Record<string, {
      id: string;
      etag?: string;
      cancelled?: boolean;
      guests?: { email: string; response: string; self?: boolean }[];
      /** Only these addresses can be removed by editing an occurrence's extra guests. */
      extraEmails?: string[];
      guestsIncomplete?: boolean;
      location?: string;
      joinUrl?: string;
    }>;
  };
  /** The people invited, by id. Being invited lets a person see the event, and nothing it links (COM-07). */
  attendees: string[];
  /**
   * G7: people invited to one occurrence only, beside those invited to all of it, by the occurrence's `recurrenceId`.
   * They see and answer that occurrence and no other.
   */
  occurrences?: { recurrenceId: string; attendees: string[]; excluded?: string[]; unanswered?: string[] }[];
  /** G7: what invitees answered, for the whole event, or for one occurrence when `recurrenceId` names it, which then holds there. */
  responses?: EventResponseRecord[];
  /** Files it links, by their resource. Whoever opens one needs their own access to it. */
  attachments: { type: string; id: string }[];
  /** Optional structured meeting agenda attached to the event (MA5; AGH-140). */
  agenda?: CalendarEventAgenda;
  color?: string;
  descriptionLines?: DescriptionLine[];
  guestPermissions?: GuestPermissions;
  /** Whether it counts as busy time in free and busy. */
  busy: boolean;
  /** `private`: only those who may change the calendar see more than that it is busy. */
  visibility: "default" | "public" | "private";
  /** What an imported event's source said that is not modelled here, written back unchanged on export. */
  source?: { timeZone?: string; kept?: CalendarProperty[]; keptComponents?: CalendarComponent[] };
  /** The settings left to their defaults when it was made, so that what was decided can be explained (GLB-030). */
  defaults?: string[];
  /** The earliest instant an occurrence can start, in milliseconds, with a day to spare for the widest zones. */
  firstAt: number;
  /** The latest instant an occurrence can end, likewise; `null` when the series has no end. */
  lastAt: number | null;
  version: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** How an invitee answered: going, not going, maybe, or sending their attending agent (MA10; AGH-190). */
export type EventResponse = "accepted" | "declined" | "tentative" | "agent";
export interface EventResponseRecord {
  person: string;
  recurrenceId?: string;
  response: EventResponse;
  /** The note sent with this automatic decline, private to its sender and the organizer. */
  declineMessage?: string;
  /** The attending agent's name when `response === "agent"`, shown to attendees as "Pico · attending for Carol" (AGH-190). */
  agentName?: string;
  /** Private prepared update text for the attending agent; visible ONLY to `person` (AGH-192). */
  update?: string;
  at: number;
}

/** Everyone an event invites: to all of it, or to one of its occurrences. Kept as its attendees so their invitations are found. */
export const inviteesOf = (event: Pick<EventRecord, "attendees" | "occurrences">): string[] =>
  [...new Set([...event.attendees, ...(event.occurrences ?? []).flatMap((entry) => entry.attendees)])];

export interface AppointmentScheduleRecord extends AppointmentSchedule { workspace: string; owner: string }
/** A request and private guest link both select one booking. The secret sent by mail is stored only as a digest here. */
export interface GuestAppointmentRecord {
  id: string; workspace: string; calendar: string; schedule: string; scheduleVersion: number; publicId: string; requestId: string; manageHash: string;
  start: string; end: string; title: string; timeZone: string; name: string; email: string; bufferMinutes: number;
  answers?: BookingAnswer[];
  description?: string;
  reminderMinutes?: number[];
  event: string; meeting?: string; meetingCode?: string; organizerEmail?: string; cancelled: boolean;
}

/** The lead belongs only to the person who selected it. Each new selection invalidates older queued work. */
export interface EventReminder { person: string; minutes: number; selection: string }

export interface CalendarRepository {
  listForIndex(workspace: string, after: string, limit: number): Promise<string[]>;
  reminder(workspace: string, event: string, person: string): Promise<EventReminder | undefined>;
  reminders(workspace: string, event: string): Promise<EventReminder[]>;
  /** Events with a saved reminder, optionally for just one person changing their time zone. */
  reminderEvents(workspace: string, person?: string): Promise<string[]>;
  saveReminder(workspace: string, event: string, reminder: EventReminder): Promise<void>;
  removeReminder(workspace: string, event: string, person: string): Promise<void>;
  /** The calendars a person owns, their own first, then by when they were made. */
  calendars(workspace: string, owner: string): Promise<CalendarRecord[]>;
  calendar(workspace: string, id: string): Promise<CalendarRecord | undefined>;
  putCalendar(calendar: CalendarRecord): Promise<void>;
  /** Removes a calendar and its events. */
  removeCalendar(workspace: string, id: string): Promise<void>;
  /** The events of these calendars whose occurrences can fall between two instants (milliseconds), in no order. */
  events(workspace: string, calendars: string[], from: number, to: number): Promise<EventRecord[]>;
  /** The events a person is invited to whose occurrences can fall between two instants. */
  invitations(workspace: string, person: string, from: number, to: number): Promise<EventRecord[]>;
  event(workspace: string, id: string, lock?: "update"): Promise<EventRecord | undefined>;
  /** Candidate rows and their calendars from a single snapshot. A missing calendar can be a virtual primary. */
  eventsForIndex?(workspace: string, ids: string[]): Promise<{ event: EventRecord; calendar?: CalendarRecord }[]>;
  /** The event of a calendar with a `uid`: an event that comes back, from an import, finds itself. */
  eventByUid(workspace: string, calendar: string, uid: string): Promise<EventRecord | undefined>;
  /** Adds an event or replaces it whole, its attendees with it. */
  putEvent(event: EventRecord): Promise<void>;
  removeEvent(workspace: string, id: string): Promise<void>;

  /** An organization's business calendars, oldest first. */
  businessCalendars(workspace: string): Promise<BusinessCalendarRecord[]>;
  businessCalendar(workspace: string, id: string): Promise<BusinessCalendarRecord | undefined>;
  putBusinessCalendar(calendar: BusinessCalendarRecord): Promise<void>;
  /** Adds a version, unless the calendar has that one already: answers whether it was added. A version is never replaced. */
  addBusinessCalendarVersion(version: BusinessCalendarVersion): Promise<boolean>;
  businessCalendarVersion(workspace: string, calendar: string, version: number): Promise<BusinessCalendarVersion | undefined>;
  /** A calendar's versions, newest first. */
  businessCalendarVersions(workspace: string, calendar: string): Promise<BusinessCalendarVersion[]>;
  publishedSchedules(workspace: string): Promise<AppointmentScheduleRecord[]>;
  appointmentSchedules(workspace: string, calendar: string): Promise<AppointmentScheduleRecord[]>;
  appointmentSchedule(workspace: string, id: string): Promise<AppointmentScheduleRecord | undefined>;
  publishedSchedule(publicId: string): Promise<AppointmentScheduleRecord | undefined>;
  putSchedule(schedule: AppointmentScheduleRecord, expectedVersion: number | null): Promise<boolean>;
  guestRequest(publicId: string, requestId: string): Promise<GuestAppointmentRecord | undefined>;
  booking(workspace: string, id: string): Promise<GuestAppointmentRecord | undefined>;
  managedBooking(manageHash: string): Promise<GuestAppointmentRecord | undefined>;
  bookingsIn(workspace: string, calendar: string, from: number, to: number): Promise<GuestAppointmentRecord[]>;
  putBooking(booking: GuestAppointmentRecord): Promise<void>;
  /** Holds the current event and the sources of its access together while recording a personal notification. */
  deliverAtomically?<T>(change: (store: CalendarRepository) => Promise<T>): Promise<T>;
  atomically<T>(change: (store: CalendarRepository) => Promise<T>): Promise<T>;

  /** Organization buildings for conference rooms and working locations (BP34). */
  buildings(workspace: string, ids?: string[]): Promise<BuildingRecord[]>;
  building(workspace: string, id: string): Promise<BuildingRecord | undefined>;
  putBuilding(building: BuildingRecord): Promise<void>;
  removeBuilding(workspace: string, id: string): Promise<void>;

  /** Organization bookable conference rooms and equipment resources (BP34). */
  resources(workspace: string, ids?: string[]): Promise<ResourceRecord[]>;
  resource(workspace: string, id: string): Promise<ResourceRecord | undefined>;
  putResource(resource: ResourceRecord): Promise<void>;
  removeResource(workspace: string, id: string): Promise<void>;
  /** Events with accepted bookings for any of the given resources overlapping `[from, to]`. */
  resourceEvents(workspace: string, resourceIds: string[], from: number, to: number): Promise<EventRecord[]>;

  /** Per-day and repeating weekly (`weekly:1`..`weekly:7`) working locations (BP34). */
  workLocations(workspace: string, people: string[], dates?: string[]): Promise<WorkLocationRecord[]>;
  putWorkLocation(record: WorkLocationRecord): Promise<void>;
  removeWorkLocation(workspace: string, person: string, date: string): Promise<void>;

  /** Discoverable calendars and member subscriptions for shared team calendars (BP34). */
  workspaceCalendars(workspace: string): Promise<CalendarRecord[]>;
  subscriptions(workspace: string, person: string): Promise<CalendarSubscriptionRecord[]>;
  putSubscription(record: CalendarSubscriptionRecord): Promise<void>;
  removeSubscription(workspace: string, person: string, calendar: string): Promise<void>;

  /** Idempotency & provenance records for events automatically extracted from Mail (BP34). */
  mailImport(workspace: string, person: string, sourceKey: string): Promise<MailImportRecord | undefined>;
  mailImports(workspace: string, person: string): Promise<MailImportRecord[]>;
  putMailImport(record: MailImportRecord): Promise<void>;
}

export const CALENDAR_REPOSITORY = token<CalendarRepository>("calendar.repository", "where calendars, their events, and business calendars with their versions are kept");
