import { randomInt, randomUUID } from "node:crypto";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";
import type { JoinCall } from "@open-workspace/core/call-invitations";
import type { AdmissionDecision, CallOrigin, CallView, JoinAnswer } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallOriginRules, Calls } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { MeetingAccess, MeetingRecord, MeetRepository, MessageRecord } from "./repository.ts";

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
  access: MeetingAccess;
  guests: boolean;
  createdAt: number;
  revision: number;
  /** What the caller is in it: its host, a co-host, invited, or none of these. */
  you: "host" | "cohost" | "invited" | "none";
  /** The call that runs it now, if one does. */
  call?: { id: string; state: string; startedAt?: number };
}

export interface MessageView { id: string; call: string; author: { id: string; name: string }; text: string; at: number }

export interface MeetService {
  rules: CallOriginRules[];
  create(context: ExecutionContext, input: Partial<Pick<MeetingRecord, "title" | "start" | "end" | "timeZone" | "recurrence" | "access" | "guests" | "invitees" | "cohosts">>): Promise<MeetingView>;
  get(context: ExecutionContext, which: { meeting?: string; code?: string }): Promise<MeetingView>;
  list(context: ExecutionContext, limit: number): Promise<MeetingView[]>;
  update(context: ExecutionContext, id: string, change: Partial<Pick<MeetingRecord, "title" | "start" | "end" | "timeZone" | "recurrence" | "access" | "guests" | "invitees" | "cohosts">>, expectedRevision?: number): Promise<MeetingView>;
  /** Starts the meeting's call now, or answers the one that runs. */
  startSession(context: ExecutionContext, which: { meeting?: string; title?: string }): Promise<{ meeting: MeetingView; call: CallView }>;
  join(context: ExecutionContext, which: { meeting?: string; code?: string }, options: JoinCall): Promise<{ meeting: MeetingView; join: JoinAnswer }>;
  sessions(context: ExecutionContext, meeting: string, limit: number): Promise<CallView[]>;
  callPeople(context: ExecutionContext, invitees: string[]): Promise<CallView>;
  post(context: ExecutionContext, call: string, text: string): Promise<MessageView>;
  messages(context: ExecutionContext, call: string): Promise<MessageView[]>;
}

const letters = "abcdefghijklmnopqrstuvwxyz";
/** A code like Google Meet's, three letters, four, three: 26^10 of them, too many to guess one (RTC-026). */
export function newCode() {
  const pick = (count: number) => Array.from({ length: count }, () => letters[randomInt(letters.length)]).join("");
  return `${pick(3)}-${pick(4)}-${pick(3)}`;
}

const noSuchMeeting = () => new WorkspaceError("not_found", "There is no meeting with that code here. Check the code, or ask the organizer for the link.");

export function createMeetService(options: {
  repository: MeetRepository;
  calls: Calls;
  events?: Events;
  memberships?: Memberships;
  defaults(workspace: string): Promise<{ access: MeetingAccess; guests: boolean }>;
  now?: () => number;
}): MeetService {
  const { repository, calls } = options;
  const now = options.now ?? Date.now;
  const origin = (meeting: MeetingRecord): CallOrigin => ({ type: MEETING_ORIGIN, id: meeting.id });
  const standing = (meeting: MeetingRecord, user: string): MeetingView["you"] =>
    meeting.host === user ? "host" : meeting.cohosts.includes(user) ? "cohost" : meeting.invitees.includes(user) ? "invited" : "none";

  async function view(context: ExecutionContext, meeting: MeetingRecord): Promise<MeetingView> {
    const running = await calls.running(meeting.workspace, origin(meeting));
    const you = standing(meeting, context.actor.id);
    const manages = you === "host" || you === "cohost";
    const host = (await options.memberships?.people(meeting.workspace, [meeting.host]).catch(() => []))?.[0];
    return {
      id: meeting.id, code: meeting.code, link: `#/meet/${meeting.code}`, ...(meeting.title ? { title: meeting.title } : {}),
      host: { id: meeting.host, name: host?.name ?? meeting.host }, cohosts: manages ? meeting.cohosts : [], invitees: manages ? meeting.invitees : [],
      ...(meeting.start !== undefined ? { start: meeting.start } : {}), ...(meeting.end !== undefined ? { end: meeting.end } : {}), timeZone: meeting.timeZone,
      ...(meeting.recurrence ? { recurrence: meeting.recurrence } : {}), access: meeting.access, guests: meeting.guests, createdAt: meeting.createdAt, revision: meeting.revision,
      you,
      ...(running ? { call: { id: running.id, state: running.state, ...(running.startedAt ? { startedAt: running.startedAt } : {}) } } : {}),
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
    if (!meeting || meeting.workspace !== context.workspace) throw noSuchMeeting();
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
    async admit(context, _origin, call) {
      if (context.actor.id === call.createdBy) return { outcome: "admit", role: "host", reason: "Started the call", source: "call.starter" };
      const participant = await calls.participant(context, call.id);
      if (participant && participant.admission !== "removed") return { outcome: "admit", role: context.role === "guest" ? "guest" : "participant", reason: "Called", source: "call.invitation" };
      return { outcome: "deny", role: "participant", reason: "Only the people called join this call.", source: "call.invitation" };
    },
  };
  async function meetingRulesFor(context: ExecutionContext, which: CallOrigin): Promise<AdmissionDecision> {
    const meeting = await repository.meeting(context.workspace, which.id);
    if (!meeting) return { outcome: "deny", role: "participant", reason: "This meeting no longer exists.", source: "meeting.missing" };
    const you = standing(meeting, context.actor.id);
    if (context.role === "guest" && (!meeting.guests || !(await options.defaults(context.workspace)).guests)) {
      return { outcome: "deny", role: "guest", reason: "Guests cannot join this meeting.", source: "meeting.guests.off" };
    }
    if (you === "host") return { outcome: "admit", role: "host", reason: "Hosts the meeting", source: "meeting.host" };
    if (you === "cohost") return { outcome: "admit", role: "cohost", reason: "Co-hosts the meeting", source: "meeting.cohost" };
    const guest = context.role === "guest";
    if (you === "invited") return { outcome: "admit", role: guest ? "guest" : "participant", reason: "Invited to the meeting", source: "meeting.invitee" };
    if (guest) {
      return { outcome: "wait", role: "guest", reason: "Guests ask to join, and a host lets them in", source: "meeting.guests" };
    }
    if (meeting.access === "restricted") return { outcome: "wait", role: "participant", reason: "Only people invited join this meeting directly; others ask", source: "meeting.access.restricted" };
    return { outcome: "admit", role: "participant", reason: meeting.access === "open" ? "Anyone with the link joins this meeting" : "A member of the organization", source: `meeting.access.${meeting.access}` };
  }

  async function create(context: ExecutionContext, input: Parameters<MeetService["create"]>[1]) {
    if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests of the organization cannot make meetings.");
    const defaults = await options.defaults(context.workspace);
    const [invitees, cohosts] = await Promise.all([members(context, input.invitees), members(context, input.cohosts)]);
    if (input.start !== undefined && input.end !== undefined && input.end <= input.start) throw new WorkspaceError("invalid_input", "A meeting ends after it starts.");
    const meeting = await repository.atomically(async (store) => {
      let code = newCode();
      while (await store.meetingByCode(code)) code = newCode();
      const made: MeetingRecord = {
        id: randomUUID(), workspace: context.workspace, code, ...(input.title?.trim() ? { title: input.title.trim() } : {}), host: context.actor.id,
        cohosts: cohosts.filter((id) => id !== context.actor.id), invitees: invitees.filter((id) => id !== context.actor.id),
        ...(input.start !== undefined ? { start: input.start } : {}), ...(input.end !== undefined ? { end: input.end } : {}),
        timeZone: input.timeZone ?? context.localization?.timeZone ?? "UTC", ...(input.recurrence ? { recurrence: input.recurrence } : {}),
        access: input.access ?? defaults.access, guests: (input.guests ?? true) && defaults.guests, createdBy: context.actor.id, createdAt: now(), revision: 1,
      };
      await store.putMeeting(made);
      await options.events?.publish(context, "meet.meeting.created", { meeting: made.id, code: made.code }, { subject: made.id });
      return made;
    });
    return view(context, meeting);
  }

  const service: MeetService = {
    rules: [meetingRules, callRules],
    create,
    async get(context, which) { return view(context, await find(context, which)); },
    async list(context, limit) {
      return Promise.all((await repository.meetingsOf(context.workspace, context.actor.id, limit)).map((meeting) => view(context, meeting)));
    },
    async update(context, id, change, expectedRevision) {
      const [invitees, cohosts] = await Promise.all([change.invitees && members(context, change.invitees), change.cohosts && members(context, change.cohosts)]);
      const defaults = await options.defaults(context.workspace);
      const meeting = await repository.atomically(async (store) => {
        const current = await store.meeting(context.workspace, id);
        if (!current || standing(current, context.actor.id) === "none") throw noSuchMeeting();
        hostOnly(current, context);
        if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new WorkspaceError("conflict", "Someone changed this meeting since you opened it. Reload it to see their change.");
        if (cohosts && standing(current, context.actor.id) !== "host") throw new WorkspaceError("forbidden", "Only the meeting's host names its co-hosts.");
        const next: MeetingRecord = {
          ...current, ...(change.title !== undefined ? { title: change.title.trim() } : {}), ...(change.access ? { access: change.access } : {}),
          ...(change.guests !== undefined ? { guests: change.guests && defaults.guests } : {}), ...(invitees ? { invitees: invitees.filter((user) => user !== current.host) } : {}),
          ...(cohosts ? { cohosts: cohosts.filter((user) => user !== current.host) } : {}), ...(change.start !== undefined ? { start: change.start } : {}),
          ...(change.end !== undefined ? { end: change.end } : {}), ...(change.timeZone ? { timeZone: change.timeZone } : {}),
          ...(change.recurrence !== undefined ? { recurrence: change.recurrence } : {}), revision: current.revision + 1,
        };
        if (next.start !== undefined && next.end !== undefined && next.end <= next.start) throw new WorkspaceError("invalid_input", "A meeting ends after it starts.");
        if (!next.title) delete next.title;
        await store.putMeeting(next);
        await options.events?.publish(context, "meet.meeting.changed", { meeting: next.id, revision: next.revision, fields: Object.keys(change) }, { subject: next.id });
        return next;
      });
      // Narrower rules reach the call that runs: whoever they no longer let in is removed, down to the media (RTC-025).
      if (change.access || change.guests === false || change.invitees || change.cohosts) await calls.revisit(context, origin(meeting));
      return view(context, meeting);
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
    async callPeople(context, invitees) {
      const people = [...new Set(invitees)].filter((user) => user !== context.actor.id);
      if (!people.length) throw new WorkspaceError("invalid_input", "Name at least one person to call.");
      return calls.start(context, { origin: { type: CALL_ORIGIN, id: randomUUID() }, mode: people.length === 1 ? "direct" : "group", invitees: people });
    },
    async post(context, callId, text) {
      const body = text.trim();
      if (!body) throw new WorkspaceError("invalid_input", "A message has some text.");
      const call = await calls.get(context, callId);
      const participant = call && await calls.participant(context, callId);
      if (!call || !participant || participant.admission !== "admitted") throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
      if (call.state === "ended" || call.state === "failed") throw new WorkspaceError("precondition_failed", "This call has ended.");
      const message: MessageRecord = {
        id: randomUUID(), workspace: context.workspace, meeting: call.origin.type === MEETING_ORIGIN ? call.origin.id : "", call: callId, author: context.actor.id,
        authorName: context.actor.name, text: body.slice(0, 4_000), at: now(),
      };
      await repository.atomically(async (store) => {
        await store.putMessage(message);
        await options.events?.publish(context, "meet.message.posted", { call: callId, message: message.id }, { subject: callId });
      });
      return { id: message.id, call: callId, author: { id: message.author, name: message.authorName }, text: message.text, at: message.at };
    },
    async messages(context, callId) {
      const participant = await calls.participant(context, callId);
      if (!participant || (participant.admission !== "admitted" && participant.admission !== "left")) throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
      return (await repository.messages(context.workspace, callId, 500)).map((message) => ({
        id: message.id, call: message.call, author: { id: message.author, name: message.authorName }, text: message.text, at: message.at,
      }));
    },
  };
  return service;
}
