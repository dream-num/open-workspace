import type { DelegationLists } from "@open-workspace/core/agent-delegation";
import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { LocaleTag } from "@open-workspace/core/localization";
import { token } from "@open-workspace/server-core/module";

/*
 * What Meet keeps (R2; DESIGN.md): meetings, the business objects people join by a link, and the messages written in a
 * meeting's call. Each time a meeting is held is a call of the RTC module (RTC-009); calls, participants and their
 * media are RTC's tables, never Meet's.
 */

/** Who may join a meeting without a host letting them in, as Google Meet's meeting access says it. */
export const meetingAccess = ["open", "trusted", "restricted"] as const;
export type MeetingAccess = (typeof meetingAccess)[number];

/**
 * The languages of what is said in a meeting (GLB-050), each kept on its own: the captions people read and the
 * transcript a transcription writes. Neither is taken from anyone's interface language, which is each participant's
 * own and decides only the page they see, nor from the meeting's time zone. Left out: not chosen, and whoever turns
 * captions or a transcription on chooses then.
 */
export interface MeetingLanguages {
  caption?: LocaleTag;
  transcription?: LocaleTag;
}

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
  /** The languages of its captions and its transcript (G7); absent when neither was chosen. */
  languages?: MeetingLanguages;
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

/**
 * A host's appointment of their own agent to a meeting (MA1; docs/design/agent-host.md, sections 5 and 8): what Meet
 * keeps of it. The appointment itself is a delegation, kept beside the grants (AGENT_DELEGATIONS); here is what is the
 * meeting's: whether it waits for the meeting's next call or is in force for one, whether every occurrence gets one,
 * and what the host chose for it. One per meeting, since one agent hosts a call.
 */
export interface AgentAppointmentRecord {
  workspace: string;
  meeting: string;
  /** Who appointed: the meeting's host then. The appointment ends when they no longer are. */
  host: string;
  /** `waiting`: the meeting's next call gets it when it starts. `appointed`: in force for `call`, by `delegation`. */
  state: "waiting" | "appointed";
  call?: string;
  delegation?: string;
  /** For a recurring meeting: every occurrence's call gets an appointment of its own (AGH-003). */
  series: boolean;
  /** What the host chose: the lists, and what the agent's hearing and voice follow once they exist (MA2, MA3). */
  settings: { lists?: DelegationLists; hear?: boolean; notes?: boolean; voice?: string; language?: string; quiet?: boolean };
  revision: number;
  updatedAt: number;
}

export interface MeetRepository {
  agentAppointment(workspace: string, meeting: string): Promise<AgentAppointmentRecord | undefined>;
  /** The appointment in force for a call. */
  agentAppointmentOfCall(workspace: string, call: string): Promise<AgentAppointmentRecord | undefined>;
  putAgentAppointment(appointment: AgentAppointmentRecord): Promise<void>;
  removeAgentAppointment(workspace: string, meeting: string): Promise<void>;
  /** A meeting's planned agenda (`meeting:<id>`) or a specific call's agenda (`call:<id>`). */
  agenda(workspace: string, scopeKey: string): Promise<MeetingAgenda | undefined>;
  /** The agenda recorded for a specific call, if any. */
  agendaByCall(workspace: string, call: string): Promise<MeetingAgenda | undefined>;
  /** The most recent call's agenda for a meeting (excluding `excludeCall`), to recall open items on recurrence (AGH-016). */
  previousCallAgenda(workspace: string, meeting: string, excludeCall?: string): Promise<MeetingAgenda | undefined>;
  putAgenda(scopeKey: string, agenda: MeetingAgenda): Promise<void>;
  meeting(workspace: string, id: string): Promise<MeetingRecord | undefined>;
  meetingByCode(code: string): Promise<MeetingRecord | undefined>;
  /** Reserve a new meeting. A collision on its id or public code leaves both existing meetings untouched. */
  insertMeeting(meeting: MeetingRecord): Promise<boolean>;
  putMeeting(meeting: MeetingRecord): Promise<void>;
  /** The meetings a person hosts, co-hosts or was invited to, the newest first. */
  meetingsOf(workspace: string, user: string, limit: number): Promise<MeetingRecord[]>;
  messages(workspace: string, call: string, limit: number): Promise<MessageRecord[]>;
  putMessage(message: MessageRecord): Promise<void>;
  atomically<T>(change: (store: MeetRepository) => Promise<T>): Promise<T>;
}

export const MEET_REPOSITORY = token<MeetRepository>("meet.repository", "where meetings and the messages of their calls are kept");
