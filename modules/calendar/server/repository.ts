import type { BusinessCalendarRules } from "@open-workspace/intl/business";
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

export interface CalendarRepository {
  /** An organization's calendars, oldest first. */
  businessCalendars(workspace: string): Promise<BusinessCalendarRecord[]>;
  businessCalendar(workspace: string, id: string): Promise<BusinessCalendarRecord | undefined>;
  putBusinessCalendar(calendar: BusinessCalendarRecord): Promise<void>;
  /** Adds a version, unless the calendar has that one already: answers whether it was added. A version is never replaced. */
  addBusinessCalendarVersion(version: BusinessCalendarVersion): Promise<boolean>;
  businessCalendarVersion(workspace: string, calendar: string, version: number): Promise<BusinessCalendarVersion | undefined>;
  /** A calendar's versions, newest first. */
  businessCalendarVersions(workspace: string, calendar: string): Promise<BusinessCalendarVersion[]>;
  atomically<T>(change: (store: CalendarRepository) => Promise<T>): Promise<T>;
}

export const CALENDAR_REPOSITORY = token<CalendarRepository>("calendar.repository", "where business calendars and their versions are kept");
