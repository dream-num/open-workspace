import type {
  AdmissionDecision, CallMode, CallOrigin, CallPolicy, CallView, InvitationView, JoinAnswer, ParticipantView,
} from "@open-workspace/core/call";
import type { CallLiveMessage } from "@open-workspace/core/call-agent";
import type { MeetingAutoCapture } from "@open-workspace/core/call-management";
import type { JoinCall } from "@open-workspace/core/call-invitations";
import type { AttendanceChange, AttendanceReport, AttendanceSelection } from "@open-workspace/core/call-attendance";
import type { CalendarEventAgenda } from "@open-workspace/core/call-agenda";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Calls, as the modules that start them and the ones that make records of them reach them (R2; docs/requirements-rtc-
 * meet.md, RTC-001, RTC-002, RTC-022). The RTC module provides it and keeps calls, participants and their media; Chat
 * and Meet start calls from their conversations and meetings and say who may join them; recording asks who someone
 * is in a call. None of them imports another: all name this port, as the files' modules name DOCUMENTS.
 *
 * - An origin's module registers its rules for its origin type while it starts. Whoever asks to join a call of that
 *   origin is answered by those rules, as they are at that moment, with the same `AdmissionDecision` everywhere.
 * - The origin's module has checked its own resource before it starts a call: the conversation, the meeting. RTC then
 *   runs the call by the actions of the core (platform/core/src/call.ts), down to the media.
 */

/** How a module that calls start from answers who may join them. */
export interface CallOriginRules {
  /** The origin type, starting with the module's id: `meet.meeting`, `chat.conversation`. */
  type: string;
  /** Answers using the origin's current rules. RTC supplies this actor's recorded admission, or "invited"
   * while validating a proposed invitation in the same transaction. Origin rules must not re-enter call authorization. */
  admit(context: ExecutionContext, origin: CallOrigin, call: CallView, admission?: ParticipantView["admission"]): Promise<AdmissionDecision>;
  /** A title for the call, when the call has none of its own: the meeting's or the conversation's name. */
  title?(workspace: string, origin: CallOrigin): Promise<string | undefined>;
}

export interface StartCall {
  origin: CallOrigin;
  mode: CallMode;
  /** Open an instant meeting now, with the usual empty-room deadline until the first join. */
  openImmediately?: boolean;
  title?: string;
  /** People to ring, by user id: members of the organization the origin's rules admit. */
  invitees?: string[];
  policy?: Partial<CallPolicy>;
  /** Makes starting the same call twice start it once (RTC-018). Default: the context's idempotency key. */
  operationId?: string;
}

/** Private moderation notice delivered internally from RTC to the origin's module without publishing private reasons on call-wide events. */
export interface CallRestrictionNotice {
  workspace: string;
  call: string;
  target: string;
  targetUser: string;
  targetName: string;
  stopped: ("audio" | "video" | "screen")[];
  reason?: string;
  byAgent?: { id: string; name: string; of: string; ofName: string; delegation?: string };
}

export interface Calls {
  /** Registers the rules of an origin type, while the origin's module starts. */
  origin(rules: CallOriginRules): void;
  /** Subscribes internally to private participant restriction notices (e.g. mute reason) without broadcasting them on call-wide SSE events. */
  onRestrict?(listener: (notice: CallRestrictionNotice) => void | Promise<void>): () => void;
  /**
   * Starts a call for an origin the calling module has checked, with the context's actor as its host, and rings the
   * invitees. A call of the same origin that is running already is answered instead, for a meeting.
   */
  start(context: ExecutionContext, input: StartCall): Promise<CallView>;
  /** Asks to join a call: the origin's rules decide, and an admitted caller gets an endpoint and a join grant. */
  join(context: ExecutionContext, call: string, options?: JoinCall): Promise<JoinAnswer>;
  /** Resolves the current actor's offered invitation across all their endpoints. */
  answer(context: ExecutionContext, call: string, accept: boolean, options?: JoinCall): Promise<JoinAnswer | { declined: true; call: CallView }>;
  /** Only the unexpired invitations addressed to this actor in this workspace. */
  ringing(context: ExecutionContext): Promise<InvitationView[]>;
  /** The call of an origin that runs now, if one does. */
  running(workspace: string, origin: CallOrigin): Promise<CallView | undefined>;
  /** The calls an origin had, newest first: each time a meeting was held is one (RTC-009). */
  history(workspace: string, origin: CallOrigin, limit?: number): Promise<CallView[]>;
  /** A call the context takes part in or was invited to, or `undefined`. */
  get(context: ExecutionContext, call: string): Promise<CallView | undefined>;
  /** The origin of a call (e.g. a Meet meeting), for linking post-call artifacts such as minutes back to a Chat thread (AGH-253). */
  originOf?(workspace: string, call: string): Promise<CallOrigin | undefined>;
  /** Who the context is in a call, or `undefined` when they are not in it. */
  participant(context: ExecutionContext, call: string): Promise<ParticipantView | undefined>;
  /** Participants of a call: pass a workspace id for internal server lookups (all recorded rows) or an ExecutionContext for caller-visible participants (including waiting participants for hosts). */
  participants?(workspaceOrContext: string | ExecutionContext, call: string): Promise<ParticipantView[]>;
  /** Ends a call cleanly as the system (MA7 closing breakout room calls when the host closes breakouts or the main call ends). */
  closeCall?(workspace: string, call: string, reason?: string): Promise<void>;
  /** Broadcasts an ephemeral live message (such as an emoji reaction) to connected signaling sessions of a call, off the business bus (AGH-046). */
  broadcastLive?(workspace: string, call: string, message: CallLiveMessage): Promise<void>;
  /** The invitations of a call, as its participants see them. */
  invitations(context: ExecutionContext, call: string): Promise<InvitationView[]>;
  /**
   * Asks the origin's rules again about everyone admitted to its running call, and removes whoever they no longer
   * admit, down to the media (RTC-025): a member who left a conversation, a meeting's guests turned off.
   */
  revisit(context: ExecutionContext, origin: CallOrigin): Promise<void>;
  /**
   * Whether calls can be started and joined for the context's organization now (RTC-001, RTC-006): `not_enabled` where
   * the organization turned calls off. An origin's module gives it as the availability of what starts or joins a
   * call, so that its entries and the capabilities programs discover follow the real state. Optional: a module reads
   * an implementation without it as always ready.
   */
  available?(context: ExecutionContext): Promise<Availability>;
}

export const CALLS = token<Calls>("rtc.calls", "calls, their participants, admission and media");

/** Meet checks the organizer. RTC rechecks the call's organization and meeting before reading its timed seats. */
export interface CallAttendance {
  get(context: ExecutionContext, selection: AttendanceSelection): Promise<AttendanceReport>;
  change(context: ExecutionContext, change: AttendanceChange): Promise<AttendanceReport>;
}
export const CALL_ATTENDANCE = token<CallAttendance>("rtc.attendance", "attendance at one meeting occurrence");

/*
 * When an origin is held and for whom (R5): a recording follows Google Meet, which saves a meeting's recording in its
 * organizer's Drive and, when it starts within the scheduled time, shares it with the people invited who are in the
 * organizer's organization. The recording module cannot read a meeting, and Meet does not know recordings, so the
 * recording module provides this registry and each module whose origins are scheduled registers how to read one, as
 * sources register with BUSY_TIME. An origin nobody answers for is unscheduled: whoever started its call organized it.
 */

/** What an origin says of itself when a call held from it is recorded, as it is now. */
export interface OriginSchedule {
  /** The origin's business time zone, also for an unscheduled meeting. */
  timeZone?: string;
  /** Who organizes it now, by user id; absent when nobody does any more. */
  organizer?: string;
  /** The people it invites by name, members and guests alike, by user id; the organizer is not among them. */
  invitees: string[];
  /** The time it is scheduled at that `at` belongs to, in milliseconds since 1970, with the zone it was planned in; absent when it is not scheduled. */
  scheduled?: { start: number; end: number; timeZone?: string };
  /** Per-meeting auto-capture preferences chosen by the host (BP27). */
  autoCapture?: MeetingAutoCapture;
}

/** How one module's origins are read. */
export interface OriginScheduleSource {
  /** The origin type it answers for, as its calls name it: `meet.meeting`. */
  type: string;
  /** The origin's schedule around the instant `at`, or `undefined` for an origin that no longer exists. */
  schedule(workspace: string, origin: CallOrigin, at: number): Promise<OriginSchedule | undefined>;
}

export interface OriginSchedules {
  register(source: OriginScheduleSource): void;
}

/** The recording module provides it; a module names it under `optional` and registers its origins while it starts. */
export const CALL_SCHEDULES = token<OriginSchedules>("calls.schedules", "who organizes a call's origin, whom it invites and when it is scheduled");

/*
 * The calendar events an origin is held at (R5): Google Meet attaches a recording started at the scheduled time to its
 * meeting's Calendar event, where its guests find it. The calendar module provides it where it is installed, and the
 * recording module names it under `optional`; without the calendar nothing is attached, and nothing else changes.
 * Neither module knows the other, nor Meet: an event holds an origin when it links the origin among its attachments
 * by the origin's resource (`{ type: "meet.meeting", id }`), in a calendar of the organizer's own.
 */

/** An event something was attached to, with the people it invites by user id. */
export interface OriginEvent { calendar: string; event: string; attendees: string[] }

export interface OriginEventAgenda {
  calendar: string;
  event: string;
  title: string;
  description?: string;
  agenda?: CalendarEventAgenda;
  start?: number;
  end?: number;
  attendees: string[];
}

export interface OriginEvents {
  /**
   * Adds `file` to the attachments of each event of `context`'s actor's own calendars that links `origin` and has an
   * occurrence under way at `at` (milliseconds since 1970), as that actor, and answers those events. Asked again, it
   * adds nothing twice and answers the same events. Being invited to an event gives no access to what it links.
   */
  attach(context: ExecutionContext, input: { origin: CallOrigin; at: number; file: { type: string; id: string } }): Promise<OriginEvent[]>;
  /**
   * Finds the organizer's Calendar event that links `origin` (around `at`, or the nearest scheduled event) and returns
   * its title, description, optional structured agenda and attendees so Meet can seed the meeting's agenda (MA5).
   */
  agenda?(workspace: string, organizer: string, origin: CallOrigin, at?: number): Promise<OriginEventAgenda | undefined>;
  /**
   * Finds invitees who responded "Send my agent" on the organizer's Calendar event linked to `origin` (MA10; AGH-190).
   */
  attendingAgents?(workspace: string, organizer: string, origin: CallOrigin, at?: number): Promise<{ person: string; update?: string }[]>;
}

/** The calendar module provides it; the recording module names it under `optional`. */
export const CALL_EVENTS = token<OriginEvents>("calls.events", "the calendar events a call's origin is held at, and what is attached to them");

/**
 * Syncs an invitee's Calendar "Send my agent" response with a linked Meet meeting and verifies host/org allowance
 * (MA10; AGH-190, HAT-65, HAT-67). Provided by Meet; optional in Calendar.
 */
export interface LinkedMeetingSchedule {
  event: string;
  organizer: string;
  title: string;
  series: import("@open-workspace/intl/recurrence").EventSeries;
  attendees: string[];
  cancelled?: boolean;
}
export interface MeetAttendeeSync {
  splitSchedule?(context: ExecutionContext, meeting: string, previousEvent: string, nextEvent: string): Promise<string | undefined>;
  applySchedule?(context: ExecutionContext, meeting: string, schedule: LinkedMeetingSchedule): Promise<void>;
  syncFromEvent(context: ExecutionContext, input: { meeting: string; enabled: boolean; update?: string }): Promise<{ allowed: true; agentName?: string } | { allowed: false; reason: string }>;
  meetingAllowance(workspace: string, meeting: string): Promise<{ allowed: boolean; reason?: string }>;
  /** Checks the dual gate (admin attending feature enabled + AI model configured + active personal agent) for reminders and incoming-call ringing (ADR 0117). */
  attendingAvailability?(context: ExecutionContext, meeting?: string): Promise<{
    available: boolean;
    adminEnabled: boolean;
    modelConfigured: boolean;
    agentName?: string;
    reason?: string;
  }>;
}

export const MEET_ATTENDEE_SYNC = token<MeetAttendeeSync>("meet.attendee-sync", "syncs Calendar 'Send my agent' RSVPs with a linked Meet meeting", "on-use");

/** Calendar has checked the organizer and slot under its booking transaction. Meet creates its native meeting in that same transaction. */
export interface AppointmentMeetings {
  reserve(context: ExecutionContext, input: { title: string; start: number; end: number; timeZone: string }): Promise<{ id: string; code: string }>;
}
export const APPOINTMENT_MEETINGS = token<AppointmentMeetings>("meet.appointments", "native meetings created with confirmed Calendar bookings", "on-use");
