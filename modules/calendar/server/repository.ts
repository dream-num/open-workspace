import type { Attachment, Attendee, OrganizationAccess, Recurrence } from "@open-workspace/calendar-contracts";
import type { DstPolicy, Instant, TimeZoneId } from "@open-workspace/core/localization";
import type { BusinessCalendar } from "@open-workspace/core/time";
import { token } from "@open-workspace/server-core/module";

/*
 * Where calendars, events and business calendars are kept: the workspace's own database first (decision 0029), in
 * both of its forms, every row with its organization. An event is kept once, in its organizer's calendar; its
 * guests are an index beside it, so a guest finds the events they are invited to without a copy. A series is one
 * row with its rule, and an occurrence changed on its own is a row of its own that names the series and the local
 * start it replaces.
 */

export interface StoredCalendar {
  id: string;
  workspace: string;
  owner: { id: string; name: string };
  name: string;
  description?: string;
  color: string;
  timeZone: TimeZoneId;
  primary: boolean;
  organizationAccess: OrganizationAccess;
  version: number;
  createdAt: number;
}

/** A person's entry for a calendar in their list: shown or hidden, in their own color. */
export interface CalendarListEntry { workspace: string; user: string; calendar: string; shown: boolean; color?: string; addedAt: number }

export interface StoredEvent {
  id: string;
  workspace: string;
  calendar: string;
  /** For an occurrence changed on its own: the series and the local start it replaces. */
  seriesId?: string;
  recurrenceId?: string;
  title: string;
  description?: string;
  location?: string;
  allDay: boolean;
  start: string;
  end: string;
  timeZone?: TimeZoneId;
  startInstant?: Instant;
  endInstant?: Instant;
  recurrence?: Recurrence;
  dst: DstPolicy;
  transparency: "busy" | "free";
  visibility: "default" | "public" | "private";
  color?: string;
  /** `cancelled` for an occurrence of a series taken out with its changes kept. */
  status: "confirmed" | "cancelled";
  organizer: { id: string; name: string };
  attendees: Attendee[];
  attachments: Attachment[];
  timeZoneRules?: string;
  source?: { uid: string; lost?: string[] };
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  /**
   * The span the stores search by, in milliseconds: from the first instant to the last one any occurrence can
   * reach, wide enough for every zone when all day, and open-ended for a series without end.
   */
  rangeStart: number;
  rangeEnd: number;
}

export interface CalendarRepository {
  calendar(workspace: string, id: string): Promise<StoredCalendar | undefined>;
  calendars(workspace: string, ids: string[]): Promise<StoredCalendar[]>;
  /** A person's own calendars, the first one first, then by name. */
  owned(workspace: string, owner: string): Promise<StoredCalendar[]>;
  /** Adds or replaces a calendar. With `expectedVersion`, only when the stored one is at it: answers whether it was kept. */
  putCalendar(calendar: StoredCalendar, expectedVersion?: number): Promise<boolean>;
  /** Removes a calendar with its events, their guests and every person's entry for it. */
  removeCalendar(workspace: string, id: string): Promise<void>;

  list(workspace: string, user: string): Promise<CalendarListEntry[]>;
  putListEntry(entry: CalendarListEntry): Promise<void>;
  removeListEntry(workspace: string, user: string, calendar: string): Promise<void>;

  event(workspace: string, id: string): Promise<StoredEvent | undefined>;
  /** The events of some calendars whose span meets `[from, to)`, series and their changed occurrences included. */
  events(workspace: string, calendars: string[], from: number, to: number): Promise<StoredEvent[]>;
  /** The events, in any calendar, a person is a guest of whose span meets `[from, to)`, with their changed occurrences. */
  invited(workspace: string, user: string, from: number, to: number): Promise<StoredEvent[]>;
  /** The occurrences of a series changed on their own. */
  overrides(workspace: string, series: string): Promise<StoredEvent[]>;
  /** An event imported into a calendar from iCalendar, by its UID, so that importing again changes it and adds nothing. */
  bySource(workspace: string, calendar: string, uid: string): Promise<StoredEvent | undefined>;
  /** Adds or replaces an event and its guests. With `expectedVersion`, only when the stored one is at it. */
  putEvent(event: StoredEvent, expectedVersion?: number): Promise<boolean>;
  /** Removes an event; a series goes with its changed occurrences. */
  removeEvent(workspace: string, id: string): Promise<void>;
  /** Events in every organization whose span reaches past `after` and whose instants were worked out with other zone rules. */
  resolvedWithOtherRules(rules: string, after: number, limit: number): Promise<StoredEvent[]>;

  /** The latest version of each of an organization's business calendars. */
  businessCalendars(workspace: string): Promise<BusinessCalendar[]>;
  /** One business calendar, at a version or the latest. Old versions stay. */
  businessCalendar(workspace: string, id: string, version?: number): Promise<BusinessCalendar | undefined>;
  /** Keeps a new version; only the one after the latest is kept, so two changes from one version cannot both win. */
  putBusinessCalendar(workspace: string, calendar: BusinessCalendar): Promise<boolean>;

  atomically<T>(change: (store: CalendarRepository) => Promise<T>): Promise<T>;
}

export const CALENDAR_REPOSITORY = token<CalendarRepository>("calendar.repository", "where calendars, events and business calendars are kept");

/** The span of a series without end. */
export const OPEN_END = 8_640_000_000_000_000;
