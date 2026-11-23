import { token } from "@open-workspace/server-core/module";

/*
 * What Meet keeps (R2; DESIGN.md): meetings, the business objects people join by a link, and the messages written in a
 * meeting's call. Each time a meeting is held is a call of the RTC module (RTC-009); calls, participants and their
 * media are RTC's tables, never Meet's.
 */

/** Who may join a meeting without a host letting them in, as Google Meet's meeting access says it. */
export const meetingAccess = ["open", "trusted", "restricted"] as const;
export type MeetingAccess = (typeof meetingAccess)[number];

export interface MeetingRecord {
  id: string;
  workspace: string;
  /** The code in its link, `abc-defg-hij`: unique across the deployment. */
  code: string;
  title?: string;
  host: string;
  cohosts: string[];
  /** Members invited by name, who join without asking. */
  invitees: string[];
  /** When it is scheduled, in milliseconds since 1970; absent for an instant meeting. */
  start?: number;
  end?: number;
  /** The meeting's own time zone, the organizer's when it was made (GAT-12). */
  timeZone: string;
  /** A rule for repeating it, as iCalendar writes one (RFC 5545 RRULE); each time it is held is a call of its own. */
  recurrence?: string;
  access: MeetingAccess;
  /** Whether the organization's guests may ask to join. */
  guests: boolean;
  createdBy: string;
  createdAt: number;
  revision: number;
}

export interface MessageRecord {
  id: string;
  workspace: string;
  meeting: string;
  call: string;
  author: string;
  authorName: string;
  text: string;
  at: number;
}

export interface MeetRepository {
  meeting(workspace: string, id: string): Promise<MeetingRecord | undefined>;
  meetingByCode(code: string): Promise<MeetingRecord | undefined>;
  putMeeting(meeting: MeetingRecord): Promise<void>;
  /** The meetings a person hosts, co-hosts or was invited to, the newest first. */
  meetingsOf(workspace: string, user: string, limit: number): Promise<MeetingRecord[]>;
  messages(workspace: string, call: string, limit: number): Promise<MessageRecord[]>;
  putMessage(message: MessageRecord): Promise<void>;
  atomically<T>(change: (store: MeetRepository) => Promise<T>): Promise<T>;
}

export const MEET_REPOSITORY = token<MeetRepository>("meet.repository", "where meetings and the messages of their calls are kept");
