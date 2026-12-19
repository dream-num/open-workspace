import type { Documents } from "@open-workspace/server-core/documents";
import type { ResourceLinks } from "@open-workspace/server-core/resource-links";
import type { MeetingConversationLink, MeetingPostMinutesSettings } from "@open-workspace/core/call-after-meeting";
import type { AttendanceChange, AttendanceReport, AttendanceSelection } from "@open-workspace/core/call-attendance";
import {
  DEFAULT_MEET_USER_PREFERENCES,
  type HostDelegateRole,
  type MeetExternalInvite,
  type MeetUserPreferences,
  type MeetingAutoCapture,
} from "@open-workspace/core/call-management";
import type { CallAttendance } from "@open-workspace/server-core/calls";
import { randomInt, randomUUID } from "node:crypto";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";
import type { JoinCall } from "@open-workspace/core/call-invitations";
import { namesAgent } from "@open-workspace/core/agent-delegation";
import type { AdmissionDecision, CallOrigin, CallView, JoinAnswer, ListeningState } from "@open-workspace/core/call";
import type { AttendeeAgentView } from "@open-workspace/core/call-agent";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Instant, LocalDateTime, LocaleTag, TimeZoneId } from "@open-workspace/core/localization";
import { expandSeries } from "@open-workspace/intl/recurrence";
import { addLocal, createTimeService, epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { AppointmentMeetings, CallOriginRules, Calls, OriginSchedule } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { ExternalInviteRecord, MeetingAccess, MeetingLanguages, MeetingRecord, MeetRepository, MessageRecord } from "./repository.ts";

/*
 * Meetings (R2; RTC-009, RTC-012, RTC-022, RTC-026). A meeting is a business object with a code people join by; each
 * time it is held RTC runs a call whose origin is the meeting, so a recurring meeting never reuses one media room.
 * Meet's rules decide who comes in, and RTC enforces them down to the media:
 *
 * - the host and co-hosts come in as hosts; people invited by name come in;
 * - with `open` access everyone of the organization with the link comes in, with `trusted` (Google Meet's default for
 *   an organization) its members do and others ask, with `restricted` only those invited do and the rest ask;
 * - the organization's guests ask to join, where the meeting lets guests in at all. Being let into a meeting gives no
 *   access to its files or to any conversation: those are decided by the file and the conversation.
 *
 * Direct and group calls from Meet's Calls are calls of origin `meet.call`: only the people rung may join them.
 *
 * Time (G7; GLB-028, GLB-050). A meeting keeps its own time zone, the organizer's when it is made, and its schedule as
 * instants. Whoever reads it gets the instants, the wall clock of its own zone, and the time it is held next or now, so
 * that each participant shows it in their own zone and names the meeting's where it differs; joining belongs to that
 * occurrence. Changing a person's time zone moves no meeting. The languages of captions and of the transcript are the
 * meeting's own (`MeetingLanguages`); the interface language is each reader's, from their context.
 */

export const MEETING_ORIGIN = "meet.meeting";
export const CALL_ORIGIN = "meet.call";

export interface MeetingView {
  id: string;
  code: string;
  /** The path that opens it in the page, under the workspace's own address. */
  link: string;
  title?: string;
  host: { id: string; name: string };
  cohosts: string[];
  invitees: string[];
  start?: number;
  end?: number;
  timeZone: string;
  recurrence?: string;
  /** The scheduled start and end as instants in UTC; `timeZone` is the zone they were planned in (GLB-028). */
  calendarEventId?: string;
  startAt?: Instant;
  endAt?: Instant;
  /** The scheduled start and end on the wall clock of the meeting's own zone, as its organizer planned them. */
  local?: { start: LocalDateTime; end?: LocalDateTime };
  /** The time it is held now or next: a recurring meeting's occurrence, which a join belongs to (GLB-050). Absent once a series is over. */
  occurrence?: { start: Instant; end?: Instant; local: LocalDateTime };
  /** The languages of its captions and its transcript, each its own; neither is anyone's interface language. */
  languages: MeetingLanguages;
  /** Drive file IDs attached to the meeting for grounding answers; still checked per participant (MA6). */
  files?: string[];
  /** Linked Chat conversation/thread this meeting belongs to (MA9; AGH-180). */
  conversation?: MeetingConversationLink;
  /** Host settings for posting minutes back to the linked conversation (MA9; Owner Decision #10). */
  postMinutes?: MeetingPostMinutesSettings;
  access: MeetingAccess;
  guests: boolean;
  /** Whether invited members may send their personal agent to attend this meeting (MA10; AGH-190). */
  allowAttendingAgents: boolean;
  /** Per-meeting automatic capture settings chosen by the host (BP27). */
  autoCapture?: MeetingAutoCapture;
  /** External guest emails invited to this meeting (visible to host and co-hosts; BP27). */
  externalInvitees?: MeetExternalInvite[];
  /** Invitees who configured their personal agent to attend this meeting (host sees all without private update; invitee sees own with update). */
  attendingAgents?: AttendeeAgentView[];
  createdAt: number;
  revision: number;
  /** What the caller is in it: its host, a co-host, invited, or none of these. */
  you: "host" | "cohost" | "invited" | "none";
  /** A small pre-join summary, only on explicit reads by named members of the meeting. */
  lobby?: { count: number; people: { id: string; name: string; picture?: string }[] };
  /** The call that runs it now, if one does. */
  call?: { id: string; state: string; startedAt?: number; listening?: ListeningState[] };
}

export interface MessageView { files?: string[]; id: string; call: string; author: { id: string; name: string }; byAgent?: boolean; text: string; at: number }

/** What a meeting is made or changed with. */
export type MeetingInput = Partial<Pick<MeetingRecord, "title" | "start" | "end" | "timeZone" | "recurrence" | "access" | "guests" | "allowAttendingAgents" | "autoCapture" | "invitees" | "cohosts" | "languages" | "files" | "conversation" | "postMinutes">> & { clearConversation?: boolean };

export interface MeetService {
  attendance(context: ExecutionContext, selection: AttendanceSelection | AttendanceChange): Promise<AttendanceReport>;
  rules: CallOriginRules[];
  appointments: AppointmentMeetings;
  create(context: ExecutionContext, input: MeetingInput & { calendarEvent?: boolean; projectCalendar?: string }): Promise<MeetingView>;
  get(context: ExecutionContext, which: { meeting?: string; code?: string; lobby?: boolean }): Promise<MeetingView>;
  list(context: ExecutionContext, limit: number): Promise<MeetingView[]>;
  update(context: ExecutionContext, id: string, change: MeetingInput, expectedRevision?: number): Promise<MeetingView>;
  /** Promote/demote a co-host or transfer primary host to another active organization member (BP27). */
  delegateHost(context: ExecutionContext, input: { meeting?: string; call?: string; user: string; role: HostDelegateRole }): Promise<{ meeting: MeetingView; previousRole: HostDelegateRole; role: HostDelegateRole }>;
  /** Invite an external guest by email, honoring meet.guests and organization.trustedDomainsOnly (BP27). */
  inviteExternal(context: ExecutionContext, input: { meeting: string; email: string; name?: string }): Promise<{ invite: MeetExternalInvite; meeting: MeetingView }>;
  /** Revoke an external guest invitation for a meeting (BP27). */
  revokeExternal(context: ExecutionContext, input: { meeting: string; email: string }): Promise<{ revoked: boolean; meeting: MeetingView }>;
  /** Read or update the caller's persisted Meet device/enhancement/recording preferences (BP27). */
  preferencesGet(context: ExecutionContext): Promise<MeetUserPreferences>;
  preferencesUpdate(context: ExecutionContext, patch: Partial<Omit<MeetUserPreferences, "updatedAt">>): Promise<MeetUserPreferences>;
  /** Starts the meeting's call now, or answers the one that runs. */
  startSession(context: ExecutionContext, which: { meeting?: string; title?: string }): Promise<{ meeting: MeetingView; call: CallView }>;
  join(context: ExecutionContext, which: { meeting?: string; code?: string }, options: JoinCall): Promise<{ meeting: MeetingView; join: JoinAnswer }>;
  sessions(context: ExecutionContext, meeting: string, limit: number): Promise<CallView[]>;
  callPeople(context: ExecutionContext, invitees: string[]): Promise<CallView>;
  callFiles(context: ExecutionContext, call: string): Promise<string[]>;
  uploadFolder(context: ExecutionContext, call: string): Promise<string>;
  post(context: ExecutionContext, call: string, text: string, files?: string[]): Promise<MessageView>;
  messages(context: ExecutionContext, call: string): Promise<MessageView[]>;
  /**
   * Who organizes a meeting, whom it invites and the occurrence `at` belongs to, for what a recording of it does (R5,
   * CALL_SCHEDULES): the host organizes it, as Google Meet's organizer is whoever made the meeting; its co-hosts and
   * invitees are invited by name.
   */
  schedule(workspace: string, meeting: string, at: number): Promise<OriginSchedule | undefined>;
}

const letters = "abcdefghijklmnopqrstuvwxyz";
/** A code like Google Meet's, three letters, four, three: 26^10 of them, too many to guess one (RTC-026). */
export function newCode() {
  const pick = (count: number) => Array.from({ length: count }, () => letters[randomInt(letters.length)]).join("");
  return `${pick(3)}-${pick(4)}-${pick(3)}`;
}

const noSuchMeeting = () => new WorkspaceError("not_found", "There is no meeting with that code here. Check the code, or ask the organizer for the link.");

/** A language tag as BCP 47 writes it, in its canonical form; anything else is refused with the reason. */
function languageOf(tag: LocaleTag | undefined, what: string): LocaleTag | undefined {
  if (tag === undefined || tag === "") return undefined;
  try {
    const [canonical] = Intl.getCanonicalLocales(tag);
    if (canonical) return canonical;
  } catch { /* refused below */ }
  throw new WorkspaceError("invalid_input", `The ${what} language "${tag}" is not a language tag. Write one as BCP 47 does, such as en-US or zh-CN.`);
}
/** The languages as given, each checked and kept apart; nothing chosen is nothing kept. */
function languagesOf(given: MeetingLanguages | undefined): MeetingLanguages | undefined {
  if (!given) return undefined;
  const caption = languageOf(given.caption, "caption"), transcription = languageOf(given.transcription, "transcription");
  return caption || transcription ? { ...(caption ? { caption } : {}), ...(transcription ? { transcription } : {}) } : undefined;
}
/** The longest a recurring meeting is looked ahead for its next occurrence: a year and a little, as the calendar reads. */
const AHEAD = 400 * 86_400_000;

export function createMeetService(options: {
  documents?: () => Documents | undefined;
  resourceLinks?: () => ResourceLinks | undefined;
  repository: MeetRepository;
  calls: Calls;
  attendance?: CallAttendance;
  calendar?: {
    available(): boolean;
    canSchedule?(context: ExecutionContext, projectCalendar: string): Promise<boolean>;
    enqueue(context: ExecutionContext, id: string, projectCalendar?: string): Promise<string | undefined>;
    cancelRetry(id: string): Promise<void>;
    publish(context: ExecutionContext, meeting: MeetingView, projectCalendar?: string): Promise<void>;
    update?(context: ExecutionContext, event: string, meeting: MeetingRecord, change: MeetingInput): Promise<void>;
  };
  events?: Events;
  memberships?: Memberships;
  trustedDomains?: () => TrustedDomains | undefined;
  defaults(workspace: string): Promise<{ access: MeetingAccess; guests: boolean; attendingAgents?: boolean }>;
  now?: () => number;
  /** The zone rules; the system's own when none is given. */
  time?: ITimeService;
  /** Optional hook notified after a person posts an in-call message (MA6; HAT-48). */
  onMessagePosted?(context: ExecutionContext, call: string, message: MessageRecord): void;
  /** Optional check verifying the caller may link a Chat conversation/thread to this meeting (MA9; AGH-180). */
  canLinkConversation?(context: ExecutionContext, conversation: string, thread?: string): Promise<boolean>;
}): MeetService {
  const { repository, calls } = options;
  const time = options.time ?? createTimeService();
  const now = options.now ?? (() => epochMilliseconds(time.now()));
  /** A zone the server knows, or the reason it is refused; a meeting's zone is never guessed from another. */
  const zoneOf = (zone: TimeZoneId) => {
    if (!time.isZone(zone)) throw new WorkspaceError("invalid_input", `"${zone}" is not a time zone this server knows. Name one as IANA does, such as Europe/Paris.`, { hintCapabilities: ["calendar.timezone.list"] });
    return zone;
  };
  /**
   * The time a meeting is held now or next. A meeting without a rule is held at its schedule; a recurring one at the
   * first occurrence of its rule, read on its own zone's wall clock, that has not ended (GLB-030: a start the clocks
   * skip is moved forward, a repeated one is the earlier, as iCalendar reads them).
   */
  function occurrenceOf(meeting: MeetingRecord, at = now()): MeetingView["occurrence"] {
    if (meeting.start === undefined) return undefined;
    const local = (at: number) => time.toLocal(instant(at), meeting.timeZone);
    if (meeting.calendarSchedule?.series && meeting.recurrence) {
      const next = expandSeries(time, meeting.calendarSchedule.series, { from: instant(at), to: instant(at + AHEAD), viewerZone: meeting.timeZone, limit: 1 + (meeting.calendarSchedule.series.overrides?.length ?? 0) })[0];
      return next ? { start: next.start, end: next.end, local: local(epochMilliseconds(next.start)) } : undefined;
    }
    if (!meeting.recurrence) {
      return { start: instant(meeting.start), ...(meeting.end !== undefined ? { end: instant(meeting.end) } : {}), local: local(meeting.start) };
    }
    const length = meeting.end !== undefined ? meeting.end - meeting.start : 0;
    const start = local(meeting.start);
    try {
      const [next] = expandSeries(time, {
        uid: meeting.id, recurrence: meeting.recurrence,
        time: { kind: "zoned", start, end: addLocal(start, length), timeZone: meeting.timeZone, dst: { skipped: "shiftForward", repeated: "earlier" } },
      }, { from: instant(at), to: instant(at + AHEAD), viewerZone: meeting.timeZone, limit: 1 });
      if (!next || next.time.kind !== "zoned") return undefined;
      return { start: next.start, ...(meeting.end !== undefined ? { end: next.end } : {}), local: local(epochMilliseconds(next.start)) };
    } catch {
      // A rule that cannot be read names no occurrence; the meeting is still joined as it is.
      return undefined;
    }
  }
  const origin = (meeting: MeetingRecord): CallOrigin => ({ type: MEETING_ORIGIN, id: meeting.id });
  const standing = (meeting: MeetingRecord, user: string): MeetingView["you"] =>
    meeting.host === user ? "host" : meeting.cohosts.includes(user) ? "cohost" : meeting.invitees.includes(user) ? "invited" : "none";

  async function view(context: ExecutionContext, meeting: MeetingRecord): Promise<MeetingView> {
    const running = await calls.running(meeting.workspace, origin(meeting));
    const you = standing(meeting, context.actor.id);
    const manages = you === "host" || you === "cohost";
    const host = (await options.memberships?.people(meeting.workspace, [meeting.host]).catch(() => []))?.[0];
    const occurrence = occurrenceOf(meeting);
    const defaults = await options.defaults(meeting.workspace);
    const allowAttendingAgents = meeting.allowAttendingAgents !== false && defaults.attendingAgents !== false;
    const rawAttending = (manages || you === "invited")
      ? (await repository.attendeeAgents(meeting.workspace, meeting.id)).filter((entry) => entry.enabled)
      : [];
    const externalInvitees: MeetExternalInvite[] = manages
      ? (await repository.externalInvites(meeting.workspace, meeting.id)).map((entry) => ({
        id: entry.id,
        meeting: entry.meeting,
        email: entry.email,
        ...(entry.name ? { name: entry.name } : {}),
        invitedBy: entry.invitedBy,
        invitedAt: entry.invitedAt,
      }))
      : [];
    const attendingAgents: AttendeeAgentView[] = rawAttending
      .filter((entry) => manages || entry.person === context.actor.id)
      .map((entry) => ({
        meeting: entry.meeting,
        person: entry.person,
        ...(entry.personName ? { personName: entry.personName } : {}),
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.agentName ? { agentName: entry.agentName } : {}),
        ...(entry.agentName ? { label: `${entry.agentName} · attending for ${entry.personName ?? entry.person}` } : {}),
        enabled: entry.enabled,
        ...(entry.person === context.actor.id && entry.preparedUpdate !== undefined ? { update: entry.preparedUpdate } : {}),
        ...(entry.call ? { call: entry.call } : {}),
        ...(entry.delegation ? { delegation: entry.delegation } : {}),
        updatedAt: entry.updatedAt,
      }));
    return {
      id: meeting.id, code: meeting.code, link: `#/meet/${meeting.code}`, ...(meeting.title ? { title: meeting.title } : {}),
      ...(you !== "none" && meeting.calendarSchedule ? { calendarEventId: meeting.calendarSchedule.event } : {}),
      host: { id: meeting.host, name: host?.name ?? meeting.host }, cohosts: manages ? meeting.cohosts : [], invitees: manages ? meeting.invitees : [],
      ...(meeting.start !== undefined ? { start: meeting.start } : {}), ...(meeting.end !== undefined ? { end: meeting.end } : {}), timeZone: meeting.timeZone,
      ...(meeting.recurrence ? { recurrence: meeting.recurrence } : {}),
      ...(meeting.start !== undefined ? { startAt: instant(meeting.start) } : {}), ...(meeting.end !== undefined ? { endAt: instant(meeting.end) } : {}),
      ...(meeting.start !== undefined ? { local: { start: time.toLocal(instant(meeting.start), meeting.timeZone), ...(meeting.end !== undefined ? { end: time.toLocal(instant(meeting.end), meeting.timeZone) } : {}) } } : {}),
      ...(occurrence ? { occurrence } : {}), languages: meeting.languages ?? {},
      ...(meeting.files?.length ? { files: meeting.files } : {}),
      ...(meeting.conversation ? { conversation: meeting.conversation } : {}),
      ...(meeting.postMinutes ? { postMinutes: meeting.postMinutes } : {}),
      access: meeting.access, guests: meeting.guests, allowAttendingAgents,
      ...(meeting.autoCapture ? { autoCapture: meeting.autoCapture } : {}),
      ...(externalInvitees.length ? { externalInvitees } : {}),
      ...(attendingAgents.length ? { attendingAgents } : {}),
      createdAt: meeting.createdAt, revision: meeting.revision,
      you,
      ...(running ? { call: { id: running.id, state: running.state, ...(running.startedAt ? { startedAt: running.startedAt } : {}), ...(running.listening?.length ? { listening: running.listening } : {}) } } : {}),
    };
  }

  /** A meeting the caller may see: by its id, or by its code, which is what anyone with the link has (RTC-026). */
  async function find(context: ExecutionContext, which: { meeting?: string; code?: string }) {
    let meeting: MeetingRecord | undefined;
    if (which.code !== undefined) {
      const code = meetingCodeOf(which.code);
      if (!code) throw new WorkspaceError("invalid_input", "A meeting code is ten letters, such as abc-defg-hij.");
      meeting = await repository.meetingByCode(code);
    } else if (which.meeting) {
      meeting = await repository.meeting(context.workspace, which.meeting);
      // By id, only those it names see it; anyone else has its code from a link.
      if (meeting && standing(meeting, context.actor.id) === "none") meeting = undefined;
    } else {
      throw new WorkspaceError("invalid_input", "Name the meeting by its id or its code.");
    }
    // A meeting of another organization is not found from this one: the caller's organization is the session's.
    if (!meeting || meeting.calendarSchedule?.cancelled || meeting.workspace !== context.workspace) throw noSuchMeeting();
    return meeting;
  }

  const hostOnly = (meeting: MeetingRecord, context: ExecutionContext) => {
    const role = standing(meeting, context.actor.id);
    if (role !== "host" && role !== "cohost") throw new WorkspaceError("forbidden", "Only the meeting's host and co-hosts change it.");
  };

  async function members(context: ExecutionContext, ids: string[] | undefined) {
    if (!ids?.length) return [];
    const unique = [...new Set(ids)];
    if (!options.memberships) return unique;
    const found = await options.memberships.people(context.workspace, unique);
    if (found.length !== unique.length) throw new WorkspaceError("not_found", "Some of the people named are not members of your organization.");
    return unique;
  }

  const meetingRules: CallOriginRules = {
    type: MEETING_ORIGIN,
    admit: (context, which) => meetingRulesFor(context, which),
    async title(workspace, which) { return (await repository.meeting(workspace, which.id))?.title; },
  };
  // Calls from Meet's Calls: whoever was rung, and whoever rang. Nobody else, however they got the call's id.
  const callRules: CallOriginRules = {
    type: CALL_ORIGIN,
    async admit(context, _origin, call, admission) {
      if (context.actor.id === call.createdBy) return { outcome: "admit", role: "host", reason: "Started the call", source: "call.starter" };
      if (admission && admission !== "removed" && admission !== "denied") return { outcome: "admit", role: context.role === "guest" ? "guest" : "participant", reason: "Called", source: "call.invitation" };
      return { outcome: "deny", role: "participant", reason: "Only the people called join this call.", source: "call.invitation" };
    },
  };
  async function meetingRulesFor(context: ExecutionContext, which: CallOrigin): Promise<AdmissionDecision> {
    const meeting = await repository.meeting(context.workspace, which.id);
    if (!meeting || meeting.calendarSchedule?.cancelled) return { outcome: "deny", role: "participant", reason: "This meeting no longer exists.", source: "meeting.missing" };
    const you = standing(meeting, context.actor.id);
    if (context.role === "guest" && (!meeting.guests || !(await options.defaults(context.workspace)).guests)) {
      return { outcome: "deny", role: "guest", reason: "Guests cannot join this meeting.", source: "meeting.guests.off" };
    }
    if (context.role === "guest") {
      const trusted = options.trustedDomains?.();
      if (trusted) {
        try {
          await trusted.checkUser(context.workspace, context.actor.id, "invite");
        } catch (error) {
          const reason = isWorkspaceError(error) ? error.message : "Your organization only allows guests from trusted partner domains.";
          return { outcome: "deny", role: "guest", reason, source: "organization.trusted_domains" };
        }
      }
    }
    if (you === "host") return { outcome: "admit", role: "host", reason: "Hosts the meeting", source: "meeting.host" };
    if (you === "cohost") return { outcome: "admit", role: "cohost", reason: "Co-hosts the meeting", source: "meeting.cohost" };
    const guest = context.role === "guest";
    if (you === "invited") return { outcome: "admit", role: guest ? "guest" : "participant", reason: "Invited to the meeting", source: "meeting.invitee" };
    if (guest) {
      const person = (await options.memberships?.people(context.workspace, [context.actor.id]).catch(() => []))?.[0];
      if (person?.email) {
        const ext = await repository.externalInviteByEmail(context.workspace, meeting.id, person.email);
        if (ext) return { outcome: "admit", role: "guest", reason: "Invited externally to the meeting", source: "meeting.external_invitee" };
      }
      return { outcome: "wait", role: "guest", reason: "Guests ask to join, and a host lets them in", source: "meeting.guests" };
    }
    if (meeting.access === "restricted") return { outcome: "wait", role: "participant", reason: "Only people invited join this meeting directly; others ask", source: "meeting.access.restricted" };
    return { outcome: "admit", role: "participant", reason: meeting.access === "open" ? "Anyone with the link joins this meeting" : "A member of the organization", source: `meeting.access.${meeting.access}` };
  }

  async function prepare(context: ExecutionContext, input: MeetingInput) {
    if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests of the organization cannot make meetings.");
    const defaults = await options.defaults(context.workspace);
    const [invitees, cohosts] = await Promise.all([members(context, input.invitees), members(context, input.cohosts)]);
    if (input.start !== undefined && input.end !== undefined && input.end <= input.start) throw new WorkspaceError("invalid_input", "A meeting ends after it starts.");
    // Its own zone, the organizer's when it is made (GLB-050); never the server's.
    const timeZone = zoneOf(input.timeZone ?? context.localization?.timeZone ?? "UTC");
    const languages = languagesOf(input.languages);
    const files = input.files ? [...new Set(input.files.map((id) => id.trim()).filter(Boolean))].slice(0, 20) : undefined;
    const conversation = input.conversation?.id?.trim()
      ? { id: input.conversation.id.trim(), ...(input.conversation.thread?.trim() ? { thread: input.conversation.thread.trim() } : {}) }
      : undefined;
    if (conversation && options.canLinkConversation && !await options.canLinkConversation(context, conversation.id, conversation.thread)) {
      throw new WorkspaceError("forbidden", "You must be an active member of this unencrypted conversation to link it to a meeting.");
    }
    const postMinutes = input.postMinutes
      ? {
        ...(input.postMinutes.reviewBeforePost !== undefined ? { reviewBeforePost: Boolean(input.postMinutes.reviewBeforePost) } : {}),
        ...(input.postMinutes.share ? { share: input.postMinutes.share } : {}),
      }
      : undefined;
    return async (store: MeetRepository) => {
      const made: MeetingRecord = {
        id: randomUUID(), workspace: context.workspace, code: newCode(), ...(input.title?.trim() ? { title: input.title.trim() } : {}), host: context.actor.id,
        cohosts: cohosts.filter((id) => id !== context.actor.id), invitees: invitees.filter((id) => id !== context.actor.id),
        ...(input.start !== undefined ? { start: input.start } : {}), ...(input.end !== undefined ? { end: input.end } : {}),
        timeZone, ...(input.recurrence ? { recurrence: input.recurrence } : {}), ...(languages ? { languages } : {}),
        ...(files?.length ? { files } : {}),
        ...(conversation ? { conversation } : {}),
        ...(postMinutes && Object.keys(postMinutes).length ? { postMinutes } : {}),
        access: input.access ?? defaults.access, guests: (input.guests ?? true) && defaults.guests,
        ...(input.allowAttendingAgents === false ? { allowAttendingAgents: false } : {}),
        ...(input.autoCapture ? { autoCapture: { ...input.autoCapture } } : {}),
        createdBy: context.actor.id, createdAt: now(), revision: 1,
      };
      while (!await store.insertMeeting(made)) { made.id = randomUUID(); made.code = newCode(); }
      await options.events?.publish(context, "meet.meeting.created", { meeting: made.id, code: made.code }, { subject: made.id });
      return made;
    };
  }

  async function create(context: ExecutionContext, input: MeetingInput & { calendarEvent?: boolean; projectCalendar?: string }) {
    const make = await prepare(context, input);
    const calendar = input.start !== undefined && input.calendarEvent !== false && options.calendar?.available() ? options.calendar : undefined;
    if (input.projectCalendar !== undefined && !await calendar?.canSchedule?.(context, input.projectCalendar)) {
      throw new WorkspaceError("forbidden", "Choose a project calendar you can edit.");
    }
    const made = await repository.atomically(async store => {
      const meeting = await make(store);
      const retry = await calendar?.enqueue(context, meeting.id, input.projectCalendar);
      return { meeting, retry };
    });
    const meeting = await view(context, made.meeting);
    if (calendar) {
      try {
        await calendar.publish(context, meeting, input.projectCalendar);
        if (made.retry) await calendar.cancelRetry(made.retry);
        return view(context, await find(context, { meeting: meeting.id }));
      } catch (error) {
        // The committed job keeps this same room across a transient Calendar outage.
        if (!made.retry) throw error;
      }
    }
    return meeting;
  }

  async function callForPost(context: ExecutionContext, id: string) {
    const call = await calls.get(context, id);
    const participant = call && await calls.participant(context, id);
    if (!call || participant?.admission !== "admitted") throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    if (call.state === "ended" || call.state === "failed") throw new WorkspaceError("precondition_failed", "This call has ended.");
    return { call, participant };
  }

  async function requireCallReader(context: ExecutionContext, id: string) {
    const participant = await calls.participant(context, id);
    if (!participant || (participant.admission !== "admitted" && participant.admission !== "left")) throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
  }

  const service: MeetService = {
    async attendance(ctx, selection) {
      const meeting = await find(ctx, { meeting: selection.meeting });
      if (meeting.host !== ctx.actor.id) throw new WorkspaceError("forbidden", "Only the meeting organizer can manage or read attendance.");
      if (!options.attendance) throw new WorkspaceError("not_enabled", "Attendance reporting is unavailable on this installation.");
      return "enabled" in selection ? options.attendance.change(ctx, selection) : options.attendance.get(ctx, selection);
    },
    rules: [meetingRules, callRules],
    appointments: { async reserve(context, input) {
      const make = await prepare(context, input);
      const { id, code } = await make(repository);
      return { id, code };
    } },
    create,
    async get(context, which) {
      const meeting = await view(context, await find(context, which));
      if (!which.lobby || !meeting.call || !calls.participants || meeting.you === "none" ||
        !context.role || context.role === "guest" || context.actor.kind !== "person" || context.actor.agent) return meeting;

      // Only named members get this preview. A link alone never grants roster access.
      // Keep endpoint, admission and moderation data inside the service.
      const people = await calls.participants(context.workspace, meeting.call.id);
      const self = people.find(person => person.user.id === context.actor.id && person.kind !== "agent");
      if (self && self.admission !== "invited" && self.admission !== "admitted" && self.admission !== "left") return meeting;
      const present = people.filter(person => person !== self && person.kind !== "agent" && person.admission === "admitted" &&
        person.endpoints.some(endpoint => endpoint.state !== "left"));
      meeting.lobby = {
        count: present.length,
        people: present.slice(0, 3).map(({ user }) => ({ id: user.id, name: user.name, ...(user.picture ? { picture: user.picture } : {}) })),
      };
      return meeting;
    },
    async list(context, limit) {
      return Promise.all((await repository.meetingsOf(context.workspace, context.actor.id, limit)).map((meeting) => view(context, meeting)));
    },
    async update(context, id, change, expectedRevision) {
      const [invitees, cohosts] = await Promise.all([change.invitees && members(context, change.invitees), change.cohosts && members(context, change.cohosts)]);
      const defaults = await options.defaults(context.workspace);
      if (change.timeZone) zoneOf(change.timeZone);
      const languages = change.languages ? languagesOf(change.languages) : undefined;
      const linkedConversation = change.conversation?.id?.trim()
        ? { id: change.conversation.id.trim(), ...(change.conversation.thread?.trim() ? { thread: change.conversation.thread.trim() } : {}) }
        : undefined;
      if (linkedConversation && options.canLinkConversation && !await options.canLinkConversation(context, linkedConversation.id, linkedConversation.thread)) {
        throw new WorkspaceError("forbidden", "You must be an active member of this unencrypted conversation to link it to a meeting.");
      }
      let eventToUpdate: string | undefined;
      const meeting = await repository.atomically(async (store) => {
        const current = await store.meeting(context.workspace, id);
        if (!current || current.calendarSchedule?.cancelled || standing(current, context.actor.id) === "none") throw noSuchMeeting();
        hostOnly(current, context);
        if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new WorkspaceError("conflict", "Someone changed this meeting since you opened it. Reload it to see their change.");
        if (cohosts && standing(current, context.actor.id) !== "host") throw new WorkspaceError("forbidden", "Only the meeting's host names its co-hosts.");
        const mergedPostMinutes = change.postMinutes
          ? {
            ...current.postMinutes,
            ...(change.postMinutes.reviewBeforePost !== undefined ? { reviewBeforePost: Boolean(change.postMinutes.reviewBeforePost) } : {}),
            ...(change.postMinutes.share ? { share: change.postMinutes.share } : {}),
          }
          : current.postMinutes;
        const next: MeetingRecord = {
          ...current, ...(change.title !== undefined ? { title: change.title.trim() } : {}), ...(change.access ? { access: change.access } : {}),
          ...(change.guests !== undefined ? { guests: change.guests && defaults.guests } : {}),
          ...(change.allowAttendingAgents !== undefined ? { allowAttendingAgents: change.allowAttendingAgents && defaults.attendingAgents !== false } : {}),
          ...(change.autoCapture !== undefined ? { autoCapture: { ...current.autoCapture, ...change.autoCapture } } : {}),
          ...(invitees ? { invitees: invitees.filter((user) => user !== current.host) } : {}),
          ...(cohosts ? { cohosts: cohosts.filter((user) => user !== current.host) } : {}), ...(change.start !== undefined ? { start: change.start } : {}),
          ...(change.end !== undefined ? { end: change.end } : {}), ...(change.timeZone ? { timeZone: change.timeZone } : {}),
          ...(change.recurrence !== undefined ? { recurrence: change.recurrence } : {}), ...(languages ? { languages } : {}),
          ...(change.files !== undefined ? { files: [...new Set(change.files.map((fileId) => fileId.trim()).filter(Boolean))].slice(0, 20) } : {}),
          ...(linkedConversation ? { conversation: linkedConversation } : {}),
          ...(mergedPostMinutes ? { postMinutes: mergedPostMinutes } : {}),
          revision: current.revision + 1,
        };
        if (next.start !== undefined && next.end !== undefined && next.end <= next.start) throw new WorkspaceError("invalid_input", "A meeting ends after it starts.");
        if (!next.title) delete next.title;
        if (change.files !== undefined && !next.files?.length) delete next.files;
        if (change.clearConversation && !linkedConversation) delete next.conversation;
        // Languages given and none chosen in them clear both.
        if (change.languages && !languages) delete next.languages;
        if (current.calendarSchedule && (change.start !== undefined || change.end !== undefined || change.timeZone || change.recurrence !== undefined || change.title !== undefined || invitees || cohosts)) {
          eventToUpdate = current.calendarSchedule.event;
          return next;
        }
        await store.putMeeting(next);
        await options.events?.publish(context, "meet.meeting.changed", { meeting: next.id, revision: next.revision, fields: Object.keys(change) }, { subject: next.id });
        return next;
      });
      if (eventToUpdate) {
        if (!options.calendar?.update) throw new WorkspaceError("unavailable", "Calendar must be available to change this linked event.");
        await options.calendar.update(context, eventToUpdate, meeting, change);
      }
      // Narrower rules reach the call that runs: whoever they no longer let in is removed, down to the media (RTC-025).
      if (change.access || change.guests === false || change.invitees || change.cohosts) await calls.revisit(context, origin(meeting));
      return view(context, eventToUpdate ? await find(context, { meeting: id }) : meeting);
    },
    async startSession(context, which) {
      const meeting = which.meeting ? await find(context, { meeting: which.meeting }) : await repository.meeting(context.workspace, (await create(context, { title: which.title })).id);
      if (!meeting) throw noSuchMeeting();
      hostOnly(meeting, context);
      const decision = await meetingRulesFor(context, origin(meeting));
      if (decision.outcome === "deny") throw new WorkspaceError("forbidden", decision.reason);
      const call = await calls.start(context, { origin: origin(meeting), mode: "meeting", ...(meeting.title ? { title: meeting.title } : {}) });
      return { meeting: await view(context, meeting), call };
    },
    async join(context, which, joining) {
      const meeting = await find(context, which);
      const decision = await meetingRulesFor(context, origin(meeting));
      if (decision.outcome === "deny") throw new WorkspaceError("forbidden", decision.reason);
      // The first to arrive opens this time's call; everyone after joins it (RTC-009).
      const call = await calls.running(meeting.workspace, origin(meeting))
        ?? await calls.start(context, { origin: origin(meeting), mode: "meeting", ...(meeting.title ? { title: meeting.title } : {}) });
      const join = await calls.join(context, call.id, joining);
      return { meeting: await view(context, meeting), join };
    },
    async sessions(context, id, limit) {
      const meeting = await find(context, { meeting: id });
      return calls.history(meeting.workspace, origin(meeting), limit);
    },
    async schedule(workspace, id, at) {
      const meeting = await repository.meeting(workspace, id);
      if (!meeting || meeting.calendarSchedule?.cancelled) return undefined;
      const occurrence = meeting.end !== undefined ? occurrenceOf(meeting, at) : undefined;
      const scheduled = occurrence?.end ? { start: epochMilliseconds(occurrence.start), end: epochMilliseconds(occurrence.end), timeZone: meeting.timeZone } : undefined;
      return {
        organizer: meeting.host, timeZone: meeting.timeZone,
        invitees: [...new Set([...meeting.cohosts, ...meeting.invitees])].filter((user) => user !== meeting.host),
        ...(scheduled ? { scheduled } : {}),
        ...(meeting.autoCapture ? { autoCapture: meeting.autoCapture } : {}),
      };
    },
    async delegateHost(context, input) {
      let meetingId = input.meeting?.trim();
      if (!meetingId && input.call) {
        const originFound = await calls.originOf?.(context.workspace, input.call.trim());
        if (originFound?.type === MEETING_ORIGIN) meetingId = originFound.id;
      }
      if (!meetingId) throw new WorkspaceError("invalid_input", "Name a meeting or call to delegate hosting for.");
      const targetUser = input.user.trim();
      if (!targetUser) throw new WorkspaceError("invalid_input", "Name the organization member to delegate hosting to.");
      if (targetUser === context.actor.id) throw new WorkspaceError("invalid_input", "You cannot delegate hosting to yourself.");
      // Verify primary host authorization before looking up target membership so non-hosts cannot probe directory members.
      const existing = await repository.meeting(context.workspace, meetingId);
      if (!existing || standing(existing, context.actor.id) === "none") throw noSuchMeeting();
      if (existing.host !== context.actor.id) throw new WorkspaceError("forbidden", "Only the meeting's host can delegate hosting or assign co-hosts.");
      if (options.memberships) {
        const found = await options.memberships.people(context.workspace, [targetUser]);
        if (!found.length) throw new WorkspaceError("not_found", "That person is not an active member of your organization.");
        const roleMap = options.memberships.roles ? await options.memberships.roles(context.workspace, [targetUser]) : undefined;
        const orgRole = roleMap?.get(targetUser) ?? (await options.memberships.of(targetUser)).find((w) => w.id === context.workspace)?.role;
        if (orgRole === "guest") throw new WorkspaceError("forbidden", "Guests cannot be made meeting hosts or co-hosts.");
      }
      let previousRole: HostDelegateRole = "participant";
      const updated = await repository.atomically(async (store) => {
        const current = await store.meeting(context.workspace, meetingId!);
        if (!current || standing(current, context.actor.id) === "none") throw noSuchMeeting();
        if (current.host !== context.actor.id) throw new WorkspaceError("forbidden", "Only the meeting's host can delegate hosting or assign co-hosts.");
        previousRole = current.host === targetUser ? "host" : current.cohosts.includes(targetUser) ? "cohost" : "participant";
        let nextHost = current.host;
        let nextCohosts = current.cohosts.filter((id) => id !== targetUser);
        let nextInvitees = current.invitees.filter((id) => id !== targetUser);
        if (input.role === "cohost") {
          nextCohosts = [...nextCohosts, targetUser];
        } else if (input.role === "host") {
          nextHost = targetUser;
          nextCohosts = [...new Set([...nextCohosts.filter((id) => id !== current.host), current.host])];
          nextInvitees = nextInvitees.filter((id) => id !== current.host);
        } else {
          // Demoting back to participant keeps them invited so they remain admitted without waiting.
          nextInvitees = [...new Set([...nextInvitees, targetUser])];
        }
        const next: MeetingRecord = { ...current, host: nextHost, cohosts: nextCohosts, invitees: nextInvitees, revision: current.revision + 1 };
        await store.putMeeting(next);
        await options.events?.publish(context, "meet.host.delegated", {
          meeting: next.id, ...(input.call ? { call: input.call } : {}), user: targetUser, previousRole, role: input.role, by: context.actor.id,
        }, { subject: next.id });
        await options.events?.publish(context, "meet.meeting.changed", { meeting: next.id, revision: next.revision, fields: ["host", "cohosts"] }, { subject: next.id });
        return next;
      });
      await calls.revisit(context, origin(updated));
      return { meeting: await view(context, updated), previousRole, role: input.role };
    },
    async inviteExternal(context, input) {
      const email = input.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new WorkspaceError("invalid_input", "Enter a valid email address for the external attendee.");
      const meeting = await find(context, { meeting: input.meeting });
      hostOnly(meeting, context);
      const defaults = await options.defaults(context.workspace);
      if (!defaults.guests) throw new WorkspaceError("forbidden", "Your organization does not allow external guests in meetings.");
      if (!meeting.guests) throw new WorkspaceError("forbidden", "Guests are turned off for this meeting. Enable guests in Host controls first.");
      const trusted = options.trustedDomains?.();
      if (trusted) await trusted.checkAddress(context.workspace, email, "invite");
      const record: ExternalInviteRecord = {
        id: randomUUID(),
        workspace: context.workspace,
        meeting: meeting.id,
        email,
        ...(input.name?.trim() ? { name: input.name.trim().slice(0, 120) } : {}),
        invitedBy: context.actor.id,
        invitedAt: now(),
      };
      await repository.atomically(async (store) => {
        const existing = await store.externalInviteByEmail(context.workspace, meeting.id, email);
        if (existing) record.id = existing.id;
        await store.putExternalInvite(record);
        await options.events?.publish(context, "meet.external.invited", { meeting: meeting.id, invite: record.id, email }, { subject: meeting.id });
      });
      return {
        invite: { id: record.id, meeting: record.meeting, email: record.email, ...(record.name ? { name: record.name } : {}), invitedBy: record.invitedBy, invitedAt: record.invitedAt },
        meeting: await view(context, meeting),
      };
    },
    async revokeExternal(context, input) {
      const email = input.email.trim().toLowerCase();
      const meeting = await find(context, { meeting: input.meeting });
      hostOnly(meeting, context);
      const revoked = await repository.revokeExternalInvite(context.workspace, meeting.id, email, now());
      if (revoked) await calls.revisit(context, origin(meeting));
      return { revoked, meeting: await view(context, meeting) };
    },
    async preferencesGet(context) {
      const stored = await repository.userPreferences(context.workspace, context.actor.id);
      return stored
        ? {
          noiseSuppression: stored.noiseSuppression,
          studioSound: stored.studioSound,
          appearanceTouchUp: stored.appearanceTouchUp,
          lightingAdjustment: stored.lightingAdjustment,
          recordingQuality: stored.recordingQuality,
          updatedAt: stored.updatedAt,
        }
        : { ...DEFAULT_MEET_USER_PREFERENCES, updatedAt: 0 };
    },
    async preferencesUpdate(context, patch) {
      const current = await repository.userPreferences(context.workspace, context.actor.id);
      const next = {
        workspace: context.workspace,
        user: context.actor.id,
        noiseSuppression: patch.noiseSuppression ?? current?.noiseSuppression ?? DEFAULT_MEET_USER_PREFERENCES.noiseSuppression,
        studioSound: patch.studioSound ?? current?.studioSound ?? DEFAULT_MEET_USER_PREFERENCES.studioSound,
        appearanceTouchUp: patch.appearanceTouchUp ?? current?.appearanceTouchUp ?? DEFAULT_MEET_USER_PREFERENCES.appearanceTouchUp,
        lightingAdjustment: patch.lightingAdjustment ?? current?.lightingAdjustment ?? DEFAULT_MEET_USER_PREFERENCES.lightingAdjustment,
        recordingQuality: patch.recordingQuality ?? current?.recordingQuality ?? DEFAULT_MEET_USER_PREFERENCES.recordingQuality,
        updatedAt: now(),
      };
      await repository.atomically(async (store) => {
        await store.putUserPreferences(next);
        await options.events?.publish(context, "meet.preferences.updated", { user: context.actor.id }, { subject: context.actor.id });
      });
      return {
        noiseSuppression: next.noiseSuppression,
        studioSound: next.studioSound,
        appearanceTouchUp: next.appearanceTouchUp,
        lightingAdjustment: next.lightingAdjustment,
        recordingQuality: next.recordingQuality,
        updatedAt: next.updatedAt,
      };
    },
    async callPeople(context, invitees) {
      const people = [...new Set(invitees)].filter((user) => user !== context.actor.id);
      if (!people.length) throw new WorkspaceError("invalid_input", "Name at least one person to call.");
      return calls.start(context, { origin: { type: CALL_ORIGIN, id: randomUUID() }, mode: people.length === 1 ? "direct" : "group", invitees: people });
    },
    async uploadFolder(context, id) {
      const { call } = await callForPost(context, id);
      const documents = options.documents?.();
      if (!documents?.uploadFolder) throw new WorkspaceError("not_enabled", "Drive is required to upload files.");
      const meeting = call.origin.type === MEETING_ORIGIN ? await repository.meeting(context.workspace, call.origin.id) : undefined;
      const folder = await documents.uploadFolder({ workspace: context.workspace, user: context.actor.id, context }, {
        app: "meet", appName: "Meet", place: meeting?.id ?? id, placeName: meeting?.title ?? id,
      });
      return folder.folder;
    },
    async callFiles(context, id) {
      await requireCallReader(context, id);
      return repository.callFiles(context.workspace, id);
    },
    async post(context, callId, text, given = []) {
      const body = text.trim();
      if (!body && !given.length) throw new WorkspaceError("invalid_input", "A message needs text or a file.");
      const { call, participant } = await callForPost(context, callId);
      const documents = options.documents?.();
      const caller = { workspace: context.workspace, user: context.actor.id, context };
      const files = new Set<string>();
      for (const id of new Set(given)) {
        if (!await documents?.find(caller, id)) throw new WorkspaceError("not_found", "The attachment is unavailable.");
        files.add(id);
      }
      if (!context.delegation && context.actor.kind === "person") {
        const links = options.resourceLinks?.()?.extract(body, { workspace: context.workspace, limit: 20 }) ?? [];
        for (const { ref } of links) {
          if ((ref.type === "drive.file" || ref.type === "office.link") && !files.has(ref.id) && await documents?.find(caller, ref.id)) files.add(ref.id);
        }
      }
      const message: MessageRecord = {
        id: randomUUID(), workspace: context.workspace, meeting: call.origin.type === MEETING_ORIGIN ? call.origin.id : "", call: callId, author: context.actor.id,
        authorName: context.actor.name, ...(files.size ? { files: [...files] } : {}), ...(namesAgent(context) || participant.kind === "agent" ? { byAgent: true } : {}), text: body.slice(0, 4_000), at: now(),
      };
      const meeting = files.size && message.meeting ? await repository.meeting(context.workspace, message.meeting) : undefined;
      const recordSending = files.size ? await documents?.prepareSent?.(caller, [...files], {
        app: "meet", resource: "meet.session", place: callId, name: meeting?.title ?? callId,
      }) : undefined;
      await repository.atomically(async (store) => {
        await store.putMessage(message);
        await recordSending?.();
        await options.events?.publish(context, "meet.message.posted", { call: callId, message: message.id }, { subject: callId });
      });
      options.onMessagePosted?.(context, callId, message);
      return { id: message.id, call: callId, author: { id: message.author, name: message.authorName }, ...(message.byAgent ? { byAgent: true } : {}), text: message.text, ...(message.files ? { files: message.files } : {}), at: message.at };
    },
    async messages(context, callId) {
      await requireCallReader(context, callId);
      return (await repository.messages(context.workspace, callId, 500)).map((message) => ({
        id: message.id, call: message.call, author: { id: message.author, name: message.authorName }, ...(message.byAgent ? { byAgent: true } : {}), text: message.text, ...(message.files ? { files: message.files } : {}), at: message.at,
      }));
    },
  };
  return service;
}
