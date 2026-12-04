import { randomUUID } from "node:crypto";
import { delegationListProblems, namesAgent, personInPerson, startingLists, type AgentDelegation, type DelegationLists } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver, hosts, type CallAgentRole, type CallView, type ListeningState, type ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS, CALL_ATTEND_DEFAULTS, CALL_ROLE_ACTS, callAgentCapabilities, type AgentState, type AppointRefusal, type AttendeeAgentView, type AttendeeLeaveReason, type AttendeeNoteItem, type AttendeeNoteKind, type AttendeeNotesView, type CallAgentFloor, type CallAgentSettings, type CallAgentSummary, type MayAppoint } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark, type AgentDelegations, type HostActs } from "@open-workspace/server-core/agent-delegations";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { AgentAccount, AgentAccounts } from "@open-workspace/server-core/agents";
import type { AttendeeNotesDelivery, CallAgents, CallAttendeeNotes } from "@open-workspace/server-core/call-agents";
import type { Calls, MeetAttendeeSync, OriginEvents } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Audiences } from "@open-workspace/server-core/audiences";
import { LIVE_CAPTIONS_USE } from "./captions.ts";
import type { AgentAppointmentRecord, AttendeeAgentRecord, AttendeeNotesRecord, MeetingRecord, MessageRecord, MeetRepository } from "./repository.ts";

/*
 * The agent that hosts a meeting (MA1; requirements-agent-host, AGH-001 to AGH-005, AGH-100 to AGH-105, AGH-175,
 * AGH-302; docs/design/agent-host.md, sections 2, 5, 8 and 11). Meet is the place's module: it checks who appoints
 * whom, has the delegations keep the appointment, asks RTC for the agent's place in the call, and says what happened.
 *
 * - Only a meeting's host appoints, and only their own Workspace Agent (AGH-002). Appointing, changing, holding,
 *   resuming and stopping are a person's acts in person (`personInPerson`): no agent and no app acting for the person
 *   does any of them (AGH-013; CA1's review).
 * - An appointment is one call's. Made for a meeting, it waits, and the meeting's next call gets an appointment in the
 *   host's name when it starts, whoever starts it; for a series, every occurrence does (AGH-003).
 * - It ends with its call, with the host's standing as host, by a stop, and whenever the delegations say it ended for
 *   a reason of their own. Whoever ends it, the agent leaves the call in the process that learned of it, at once.
 * - Hold and stop need no worker: RTC writes the hold, and for a stop closes the agent's endpoint itself (AGH-302).
 */

export const MEETING_CALLS = "meet.meeting";
const offer = CALL_ROLE_ACTS.host;

const refusals: Record<AppointRefusal, string> = {
  agent: "An agent appoints no agent: only a person appoints their own.",
  not_in_person: "Only a person does this, in person: an app acting for you may not appoint your agent, change it, take over from it or stop it.",
  not_meeting: "Only a meeting's call has a hosting agent.",
  not_host: "Only the meeting's host appoints an agent to it, and only their own.",
  organization: "Your organization does not let agents host meetings. An administrator changes that in Admin › Apps › Meet.",
  no_media: "This workspace has no media service, so an agent cannot join a call. An administrator connects one in Admin › Apps › Calls.",
  not_installed: "Agents in calls are not part of this installation: nothing here keeps their appointments.",
  no_agent: "You have no Workspace Agent yet. Open your agent once, and appoint it then.",
  agent_paused: "Your agent is paused. Resume it in My agents, and appoint it then.",
  another_agent: "Another agent hosts this call.",
};
const code: Partial<Record<AppointRefusal, "forbidden" | "not_configured" | "conflict" | "invalid_input">> = { no_media: "not_configured", not_installed: "not_configured", no_agent: "conflict", agent_paused: "conflict", another_agent: "conflict", not_meeting: "invalid_input" };
const refused = (reason: AppointRefusal, message?: string) => new WorkspaceError(code[reason] ?? "forbidden", message ?? refusals[reason]);
const none = () => new WorkspaceError("not_found", "No agent is appointed to this call.");
const hearingForbidden = "Your organization does not let agents hear meetings. An administrator changes that in Admin › Apps › Meet.";

export interface MeetAgentOptions {
  repository: MeetRepository;
  calls: Calls;
  /** Looked up when used: RTC provides the agent's place, the delegations are kept beside the grants, Copilot knows the face. */
  agents(): CallAgents | undefined;
  delegations(): AgentDelegations | undefined;
  hostActs?(): HostActs | undefined;
  accounts(): AgentAccounts | undefined;
  models?(): ModelService | undefined;
  feed?(): InsideAgentFeed | undefined;
  audiences?(): Audiences | undefined;
  calendarEvents?(): OriginEvents | undefined;
  notesDelivery?(): AttendeeNotesDelivery | undefined;
  memberships?: Pick<Memberships, "people" | "roles">;
  events?: Pick<Events, "publish">;
  /** Whether the organization lets agents host, attend and hear meetings, and for how long at the most. */
  policy(workspace: string): Promise<{ hosting: boolean; attending?: boolean; minutes: number; hearing?: boolean; hearingWithGuests?: boolean }>;
  log(error: unknown, message: string): void;
  now?: () => number;
}

const attendingForbiddenOrg = "Your organization does not let agents attend meetings for absent invitees. An administrator changes that in Admin › Apps › Meet.";
const attendingForbiddenHost = "The meeting host does not allow attending agents for this meeting.";

/** Builds a concise private summary for an invitee whose agent attended a meeting (AGH-191, AGH-193). */
export function buildAttendeeSummary(record: Pick<AttendeeNotesRecord, "agentName" | "meetingTitle" | "spokeUpdate" | "spokenText" | "leftReason" | "items">): string {
  const parts: string[] = [];
  const heading = record.meetingTitle ? `Private notes from ${record.agentName} for "${record.meetingTitle}"` : `Private notes from ${record.agentName}`;
  parts.push(heading);
  if (record.spokeUpdate && record.spokenText) {
    parts.push(`Prepared update shared aloud: "${record.spokenText}"`);
  }
  const questions = record.items.filter((i) => i.kind === "question");
  const decisions = record.items.filter((i) => i.kind === "decision");
  const proposals = record.items.filter((i) => i.kind === "proposal");
  const relevant = record.items.filter((i) => i.kind === "relevant");
  if (questions.length) {
    parts.push(`Questions for you (${questions.length}): ${questions.map((q) => `${q.speaker ? `${q.speaker}: ` : ""}${q.text}`).join(" | ")}`);
  }
  if (decisions.length) {
    parts.push(`Decisions (${decisions.length}): ${decisions.map((d) => d.text).join(" | ")}`);
  }
  if (proposals.length) {
    parts.push(`Proposed for you (${proposals.length}, not accepted): ${proposals.map((p) => p.text).join(" | ")}`);
  }
  if (relevant.length) {
    parts.push(`Mentions (${relevant.length}): ${relevant.map((r) => `${r.speaker ? `${r.speaker}: ` : ""}${r.text}`).join(" | ")}`);
  }
  if (!record.spokeUpdate && !record.items.length) {
    parts.push("No questions or items specifically directed to you were noted.");
  }
  if (record.leftReason === "person_joined") {
    parts.push("Your attending agent left when you joined the call.");
  }
  return parts.join("\n");
}

/** Deterministic classifier for whether a spoken/posted utterance belongs in an invitee's private notes (AGH-191). */
export function classifyAttendeeUtterance(text: string, personName: string, agentName: string): AttendeeNoteKind | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const tokens = [personName, agentName]
    .flatMap((name) => [name.trim().toLowerCase(), name.trim().toLowerCase().split(/\s+/)[0] ?? ""])
    .filter((t) => t.length >= 2);
  const mentions = tokens.some((token) => lower.includes(token));
  const isQuestion = trimmed.includes("?") || trimmed.includes("\uff1f") || /^(?:can|could|will|would|what|when|where|how|did|does|is|are|who)\b/i.test(trimmed);
  if (mentions && isQuestion) return "question";
  if (/\b(?:decided|decision|agreed|approved|confirmed|finalized|resolved)\b/i.test(lower)) return "decision";
  if (mentions && /\b(?:action|assign|assigned|follow up|owner|please|due|todo|deliver|take on|commit|by (?:monday|tuesday|wednesday|thursday|friday|tomorrow|next week))\b/i.test(lower)) {
    return "proposal";
  }
  if (mentions) return "relevant";
  return undefined;
}

interface Answer {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  listening?: ListeningState[];
  agents?: CallAgentSummary[];
  floor?: CallAgentFloor;
  settings?: CallAgentSettings;
  waiting?: boolean;
  appoint?: MayAppoint;
}
type Which = { call?: string; meeting?: string };
type StopInput = Which & { delegation?: string; role?: CallAgentRole };
type Appoint = Which & { role?: CallAgentRole; update?: string; series?: boolean; hear?: boolean; notes?: boolean; lists?: DelegationLists };
type AttendeeSetInput = Which & { enabled: boolean; update?: string };
type Update = { call: string; revision: number; lists?: DelegationLists; notes?: boolean; voice?: string; language?: string; quiet?: boolean };
type FloorInput = { call: string; delegation?: string; release?: boolean };

export function meetAgent(options: MeetAgentOptions) {
  const { repository, calls, events, log, now = Date.now } = options;
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  const publish = (context: ExecutionContext, type: string, call: string, data: Record<string, unknown>) => events?.publish(context, type, { call, ...data }, { subject: call });
  const needs = <T>(port: T | undefined): T => port ?? (() => { throw refused("not_installed"); })();
  const settingsOf = (row: AgentAppointmentRecord | undefined): CallAgentSettings | undefined => row && {
    series: row.series, ...(row.settings.notes !== undefined && { notes: row.settings.notes }), ...(row.settings.voice !== undefined && { voice: row.settings.voice }),
    ...(row.settings.language !== undefined && { language: row.settings.language }), ...(row.settings.quiet !== undefined && { quiet: row.settings.quiet }),
  };

  /** The meeting a request is about and its running call, as the caller may see them. */
  async function place(context: ExecutionContext, which: Which): Promise<{ meeting?: MeetingRecord; call?: CallView }> {
    if (!which.call && !which.meeting) throw new WorkspaceError("invalid_input", "Name a call or a meeting.");
    if (which.call) {
      let call = await calls.get(context, which.call);
      if (!call && (context.role === "owner" || context.role === "admin")) {
        // An administrator stops an agent in a call they are not in (AGH-004): the call is found by its appointment.
        const row = await repository.agentAppointmentOfCall(context.workspace, which.call);
        const running = row && await calls.running(context.workspace, { type: MEETING_CALLS, id: row.meeting });
        if (running?.id === which.call) call = running;
      }
      if (!call) {
        // An invited member who is absent from the call may still send, inspect or stop their attending agent (AGH-025, AGH-190).
        const mine = await repository.meetingsOf(context.workspace, context.actor.id, 100);
        for (const meeting of mine) {
          const running = await calls.running(context.workspace, { type: MEETING_CALLS, id: meeting.id });
          if (running?.id === which.call) return { call: running, meeting };
        }
      }
      if (!call) throw new WorkspaceError("not_found", "This call is unavailable to you.");
      if (call.origin.type !== MEETING_CALLS) return { call };
      return { call, meeting: await repository.meeting(context.workspace, call.origin.id) };
    }
    const meeting = which.meeting ? await repository.meeting(context.workspace, which.meeting) : undefined;
    // A meeting is read by the people it names; anyone else has only its code, and is told nothing here.
    const user = context.actor.id, administrator = context.role === "owner" || context.role === "admin";
    if (!meeting || !(administrator || meeting.host === user || meeting.cohosts.includes(user) || meeting.invitees.includes(user))) throw new WorkspaceError("not_found", "This meeting is unavailable to you.");
    const running = await calls.running(context.workspace, { type: MEETING_CALLS, id: meeting.id });
    return { meeting, ...(running && { call: running }) };
  }

  async function ownAgent(workspace: string, person: string): Promise<AgentAccount | AppointRefusal> {
    const account = await options.accounts()?.forPerson(workspace, person);
    if (!account || !account.active) return "no_agent";
    return account.pausedAt !== undefined ? "agent_paused" : account;
  }

  /** Whether this caller could appoint their agent here now: the same checks appointing makes, without making anything. */
  async function mayAppoint(context: ExecutionContext, meeting: MeetingRecord | undefined, call: CallView | undefined): Promise<MayAppoint> {
    const no = (reason: AppointRefusal): MayAppoint => ({ allowed: false, reason, message: refusals[reason] });
    if (namesAgent(context)) return no("agent");
    if (!personInPerson(context)) return no("not_in_person");
    if (!meeting) return no("not_meeting");
    if (meeting.host !== context.actor.id) return no("not_host");
    if (!(await options.policy(context.workspace)).hosting) return no("organization");
    const agents = options.agents(), delegations = options.delegations();
    if (!agents || !delegations) return no("not_installed");
    const allowedByPolicy = await delegations.mayAppoint?.(context, "host");
    if (allowedByPolicy && !allowedByPolicy.allowed) return { allowed: false, reason: "organization", message: allowedByPolicy.because };
    const ready = await agents.ready(context.workspace);
    if (!ready.ready) return { allowed: false, reason: "no_media", message: ready.reason };
    const account = await ownAgent(context.workspace, context.actor.id);
    if (typeof account === "string") return no(account);
    if (call && (await delegations.inForce(context.workspace, { type: CALL_RESOURCE, id: call.id })).some((each) => each.role === "host" && each.appointedBy !== context.actor.id)) return no("another_agent");
    return { allowed: true };
  }

  /** The appointment in force for a call, with its row, or nothing. */
  async function inForce(workspace: string, call: string) {
    const row = await repository.agentAppointmentOfCall(workspace, call);
    if (!row?.delegation) return undefined;
    const delegation = (await options.delegations()?.inForce(workspace, { type: CALL_RESOURCE, id: call }))?.find((each) => each.id === row.delegation);
    return delegation && { row, delegation };
  }

  /** Whether room hearing by an appointed agent is available for this caller's organization now (AGH-105, AGH-110). */
  async function hearingAvailability(context: ExecutionContext): Promise<Availability> {
    const policy = await options.policy(context.workspace);
    if (!policy.hosting) return { state: "not_enabled", reason: refusals.organization };
    if (policy.hearing === false) return { state: "not_enabled", reason: hearingForbidden };
    const agents = options.agents();
    if (!agents) return { state: "not_configured", reason: "Calls are not installed, so nothing in a call can be heard." };
    const hearing = await agents.hearingAvailable?.(context);
    if (hearing && hearing.state !== "ready") return hearing;
    const models = options.models?.();
    if (!models) return { state: "not_configured", reason: "Room hearing needs the models module." };
    return models.available(LIVE_CAPTIONS_USE, context);
  }
  async function requireHearing(context: ExecutionContext) {
    const status = await hearingAvailability(context);
    if (status.state !== "ready") throw new WorkspaceError(status.state, status.reason ?? "Room hearing is unavailable right now.");
  }

  /** Explicit leave reasons recorded before ending a delegation so `onEnded` observers finalize with the exact reason. */
  const pendingLeaveReason = new Map<string, AttendeeLeaveReason>();

  /**
   * An appointment ended, whoever ended it: the agent leaves the call from this process, now, the meeting's row says so,
   * and everyone is told once. A series keeps waiting for its next call where the call simply ended.
   */
  async function finished(delegation: AgentDelegation, by?: ExecutionContext, leaveReason?: AttendeeLeaveReason) {
    if (delegation.place.type !== CALL_RESOURCE) return;
    const call = delegation.place.id;
    const beforePlace = await options.agents()?.get(delegation.workspace, call, delegation.id).catch(() => undefined);
    const row = await repository.atomically(async (store) => {
      const found = await store.agentAppointmentOfCall(delegation.workspace, call);
      if (!found || found.delegation !== delegation.id) return undefined;
      const goesOn = found.series && (delegation.ended === "place_ended" || delegation.ended === "expired");
      if (goesOn) await store.putAgentAppointment({ workspace: found.workspace, meeting: found.meeting, host: found.host, state: "waiting", series: true, settings: found.settings, revision: found.revision + 1, updatedAt: now() });
      else await store.removeAgentAppointment(found.workspace, found.meeting);
      return found;
    });
    const meetingId = row?.meeting
      ?? (delegation.role === "attendee" ? (await repository.attendeeAgentByCall(delegation.workspace, call, delegation.appointedBy))?.meeting : undefined);
    const runningCall = meetingId ? await calls.running(delegation.workspace, { type: MEETING_CALLS, id: meetingId }).catch(() => undefined) : undefined;
    const wasListening = Boolean(beforePlace && runningCall?.id === call && runningCall.listening?.some((entry) => entry.participant === beforePlace.participant.id));
    // Leaving twice leaves once, so the agent is made to leave whether or not this process was the first to know.
    await options.agents()?.leave(delegation.workspace, call, delegation.id);
    const actor = by ?? system(delegation.workspace);
    if (wasListening && beforePlace) {
      await publish(actor, "meet.listening.changed", call, { on: false, participant: beforePlace.participant.id, by: delegation.endedBy ?? by?.actor.id ?? delegation.appointedBy, notes: false });
    }
    if (delegation.role === "attendee") {
      const pending = pendingLeaveReason.get(delegation.id);
      if (pending) pendingLeaveReason.delete(delegation.id);
      const reason: AttendeeLeaveReason = leaveReason ?? pending ?? (delegation.ended === "place_ended" ? "call_ended" : "stopped");
      await finalizeAttendeeNotes(delegation.workspace, call, delegation.appointedBy, reason).catch((error) => log(error, "Finalizing private attending notes failed"));
    }
    if (row || (delegation.role === "attendee" && beforePlace)) {
      await publish(actor, "meet.agent.stopped", call,
        { delegation: delegation.id, account: delegation.agent.id, ...((delegation.endedBy ?? by?.actor.id) && { by: delegation.endedBy ?? by?.actor.id }), reason: delegation.ended ?? "stopped" });
    }
  }

  /** Makes the appointment for a running call: the delegation, then the agent's place. `as` is the host, in whose name it is made. */
  async function appointTo(as: ExecutionContext, meeting: MeetingRecord, call: CallView, chosen: { series: boolean; settings: AgentAppointmentRecord["settings"] }, source: "consent" | "policy") {
    const agents = needs(options.agents()), delegations = needs(options.delegations());
    const ready = await agents.ready(as.workspace);
    if (!ready.ready) throw refused("no_media", ready.reason);
    const account = await ownAgent(as.workspace, meeting.host);
    if (typeof account === "string") throw refused(account);
    const lists = chosen.settings.lists ?? startingLists(offer);
    const { minutes } = await options.policy(as.workspace);
    const before = await repository.agentAppointmentOfCall(as.workspace, call.id);
    const delegation = await delegations.appoint(as, { place: { type: CALL_RESOURCE, id: call.id }, role: "host", appointedBy: meeting.host, source, ...lists,
      agent: { kind: "personal", id: account.id, name: account.name, person: meeting.host }, expiresAt: now() + minutes * 60_000 });
    const face = (await options.feed?.()?.identity?.(as.workspace, meeting.host).catch(() => undefined))?.face;
    try {
      // The roster reads "Mochi · Ada's agent": a client that knows no kind still sees whose agent it is (AGH-100).
      await agents.join(as, call.id, delegation, { id: account.id, name: account.label, of: meeting.host, hosting: true, role: "host", appointedBy: meeting.host, ...(face && { face }) });
    } catch (error) {
      // An appointment whose agent could not join is none: it is taken back, and nothing stays that could act.
      if (before?.delegation !== delegation.id) await delegations.end(as, delegation.id, "stopped").catch((failure) => log(failure, "Taking back an appointment whose agent could not join failed"));
      throw error;
    }
    const current = await repository.agentAppointment(as.workspace, meeting.id);
    await repository.putAgentAppointment({ workspace: as.workspace, meeting: meeting.id, host: meeting.host, state: "appointed", call: call.id, delegation: delegation.id,
      series: chosen.series, settings: chosen.settings, revision: (current?.revision ?? 0) + 1, updatedAt: now() });
    if (before?.delegation !== delegation.id) {
      await publish(as, "meet.agent.appointed", call.id, { delegation: delegation.id, account: account.id, by: meeting.host, ...(delegation.expiresAt !== undefined && { expiresAt: delegation.expiresAt }) });
    }
    return delegation;
  }

  /** A person in person, or the refusal: an agent, or an app acting for the person. */
  function inPerson(context: ExecutionContext) {
    if (namesAgent(context)) throw refused("agent");
    if (!personInPerson(context)) throw refused("not_in_person");
  }

  function attendeeAgentViewOf(record: AttendeeAgentRecord, includeUpdate: boolean): AttendeeAgentView {
    return {
      meeting: record.meeting,
      person: record.person,
      ...(record.personName ? { personName: record.personName } : {}),
      ...(record.agentId ? { agentId: record.agentId } : {}),
      ...(record.agentName ? { agentName: record.agentName } : {}),
      ...(record.agentName ? { label: `${record.agentName} · attending for ${record.personName ?? record.person}` } : {}),
      enabled: record.enabled,
      ...(includeUpdate && record.preparedUpdate !== undefined ? { update: record.preparedUpdate } : {}),
      ...(record.call ? { call: record.call } : {}),
      ...(record.delegation ? { delegation: record.delegation } : {}),
      updatedAt: record.updatedAt,
    };
  }

  function sanitizeUpdate(update: string | undefined): string | undefined {
    if (update === undefined) return undefined;
    const trimmed = update.trim();
    if (trimmed.length > CALL_ATTEND_DEFAULTS.maxUpdateCharacters) {
      throw new WorkspaceError("invalid_input", `A prepared update may be at most ${CALL_ATTEND_DEFAULTS.maxUpdateCharacters} characters.`);
    }
    return trimmed || undefined;
  }

  async function ensureAttendeeNotes(
    workspace: string, callId: string, person: string, agent: { id: string; name: string },
    meeting: MeetingRecord | undefined, preparedUpdate?: string,
  ): Promise<AttendeeNotesRecord> {
    return repository.atomically(async (store) => {
      const existing = await store.attendeeNotes(workspace, callId, person);
      if (existing) {
        if (preparedUpdate !== undefined && existing.preparedUpdate !== preparedUpdate) {
          const updated: AttendeeNotesRecord = { ...existing, preparedUpdate, updatedAt: now() };
          await store.putAttendeeNotes(updated);
          return updated;
        }
        return existing;
      }
      const at = now();
      const created: AttendeeNotesRecord = {
        id: randomUUID(), workspace, call: callId,
        ...(meeting ? { meeting: meeting.id, ...(meeting.title ? { meetingTitle: meeting.title } : {}) } : {}),
        person, agentId: agent.id, agentName: agent.name,
        ...(preparedUpdate !== undefined ? { preparedUpdate } : {}),
        spokeUpdate: false, items: [], summary: "", createdAt: at, updatedAt: at,
      };
      created.summary = buildAttendeeSummary(created);
      await store.putAttendeeNotes(created);
      return created;
    });
  }

  async function recordAttendeeNoteItem(
    workspace: string, callId: string, person: string, delegationId: string,
    item: { kind: AttendeeNoteKind; speaker?: string; text: string; at: number },
  ): Promise<void> {
    const trimmed = item.text.trim();
    if (!trimmed) return;
    await repository.atomically(async (store) => {
      let current = await store.attendeeNotes(workspace, callId, person);
      if (!current) {
        const plan = await store.attendeeAgentByCall(workspace, callId, person);
        const meeting = plan ? await store.meeting(workspace, plan.meeting) : undefined;
        const del = await options.delegations()?.get(workspace, delegationId).catch(() => undefined);
        const at = now();
        current = {
          id: randomUUID(), workspace, call: callId,
          ...(meeting ? { meeting: meeting.id, ...(meeting.title ? { meetingTitle: meeting.title } : {}) } : {}),
          person, agentId: del?.agent.id ?? plan?.agentId ?? "agent", agentName: del?.agent.name ?? plan?.agentName ?? "Agent",
          ...(plan?.preparedUpdate ? { preparedUpdate: plan.preparedUpdate } : {}),
          spokeUpdate: false, items: [], summary: "", createdAt: at, updatedAt: at,
        };
      }
      if (current.items.some((each) => each.kind === item.kind && each.text === trimmed && each.speaker === item.speaker)) return;
      if (current.items.length >= CALL_ATTEND_DEFAULTS.maxNoteItems) return;
      const nextItem: AttendeeNoteItem = {
        id: randomUUID(), kind: item.kind, ...(item.speaker ? { speaker: item.speaker } : {}), text: trimmed.slice(0, 2000), at: item.at,
      };
      const updated: AttendeeNotesRecord = { ...current, items: [...current.items, nextItem], updatedAt: now() };
      updated.summary = buildAttendeeSummary(updated);
      await store.putAttendeeNotes(updated);
    });
  }

  async function markAttendeeSpokeUpdate(workspace: string, callId: string, person: string, spokenText: string): Promise<void> {
    await repository.atomically(async (store) => {
      const current = await store.attendeeNotes(workspace, callId, person);
      if (!current) return;
      const updated: AttendeeNotesRecord = { ...current, spokeUpdate: true, spokenText, updatedAt: now() };
      updated.summary = buildAttendeeSummary(updated);
      await store.putAttendeeNotes(updated);
    });
  }

  async function finalizeAttendeeNotes(workspace: string, callId: string, person: string, reason: AttendeeLeaveReason): Promise<AttendeeNotesView | undefined> {
    const finalized = await repository.atomically(async (store) => {
      const current = await store.attendeeNotes(workspace, callId, person);
      if (!current) return undefined;
      if (current.deliveredAt !== undefined && current.leftReason === reason) return undefined;
      const at = now();
      const next: AttendeeNotesRecord = {
        ...current,
        leftReason: current.leftReason ?? reason,
        updatedAt: at,
        deliveredAt: current.deliveredAt ?? at,
      };
      next.summary = buildAttendeeSummary(next);
      await store.putAttendeeNotes(next);
      return next;
    });
    if (!finalized) return undefined;
    const personContext: ExecutionContext = {
      ...system(workspace),
      actor: { id: finalized.person, name: finalized.person, kind: "person" },
    };
    await events?.publish(personContext, "meet.attendee.notes.ready", {
      call: callId,
      ...(finalized.meeting ? { meeting: finalized.meeting } : {}),
      person: finalized.person,
      noteId: finalized.id,
    }, { subject: finalized.meeting ?? callId })?.catch(() => undefined);
    await options.notesDelivery?.()?.deliver(workspace, finalized).catch((error) => log(error, "Delivering private attending notes to Copilot failed"));
    return finalized;
  }

  /** Appoints an invited member's own Workspace Agent as an attending agent in a running call (AGH-025, AGH-190 to AGH-192). */
  async function appointAttending(
    context: ExecutionContext,
    meeting: MeetingRecord | undefined,
    call: CallView | undefined,
    attendingOpts?: { update?: string; source?: "consent" | "policy"; person?: string; personName?: string },
  ): Promise<Answer> {
    if (!meeting) throw refused("not_meeting");
    if (!call || callOver(call.state)) throw new WorkspaceError("conflict", "An attending agent joins a running call.");
    const person = attendingOpts?.person ?? context.actor.id;
    const source = attendingOpts?.source ?? "consent";
    if (source === "consent" && context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot send an attending agent to a meeting.");
    const invited = meeting.host === person || meeting.cohosts.includes(person) || meeting.invitees.includes(person);
    if (source === "consent") {
      const participant = await calls.participant(context, call.id);
      if (participant?.admission === "admitted") {
        throw new WorkspaceError("conflict", "You are already in this call in person; an attending agent only attends while you are absent (AGH-193).");
      }
      if (!invited) {
        throw new WorkspaceError("forbidden", "Only invited members can send an attending agent.");
      }
    } else if (!invited) {
      throw new WorkspaceError("forbidden", "Only invited members can send an attending agent.");
    }
    const policy = await options.policy(context.workspace);
    if (!policy.hosting) throw refused("organization");
    if (policy.attending === false) throw new WorkspaceError("forbidden", attendingForbiddenOrg);
    if (meeting.allowAttendingAgents === false) throw new WorkspaceError("forbidden", attendingForbiddenHost);
    const agents = needs(options.agents()), delegations = needs(options.delegations());
    if (source === "consent") {
      const allowedByPolicy = await delegations.mayAppoint?.(context, "attendee");
      if (allowedByPolicy && !allowedByPolicy.allowed) throw refused("organization", allowedByPolicy.because);
    }
    const ready = await agents.ready(context.workspace);
    if (!ready.ready) throw refused("no_media", ready.reason);
    const account = await ownAgent(context.workspace, person);
    if (typeof account === "string") throw refused(account);
    const inForceCall = await delegations.inForce(context.workspace, { type: CALL_RESOURCE, id: call.id });
    // The same agent account cannot both host and attend the same call (AGH-025).
    if (inForceCall.some((each) => each.agent.id === account.id && each.role !== "attendee")) {
      throw new WorkspaceError("conflict", "Your agent is already hosting this call.");
    }
    const existing = inForceCall.find((each) => each.role === "attendee" && each.agent.id === account.id);
    const attendeeActs = options.hostActs?.()?.of("attendee");
    const lists = startingLists(attendeeActs?.length ? attendeeActs : CALL_ROLE_ACTS.attendee);
    const delegation = await delegations.appoint(context, {
      place: { type: CALL_RESOURCE, id: call.id }, role: "attendee", appointedBy: person, source,
      ...lists,
      agent: { kind: "personal", id: account.id, name: account.name, person },
      expiresAt: now() + policy.minutes * 60_000,
    });
    const resolvedPerson = attendingOpts?.personName
      ?? (await options.memberships?.people(context.workspace, [person]).catch(() => []))?.[0]?.name
      ?? (person === context.actor.id ? context.actor.name : person);
    const face = (await options.feed?.()?.identity?.(context.workspace, person).catch(() => undefined))?.face;
    let joinedParticipant: ParticipantView;
    try {
      joinedParticipant = await agents.join(context, call.id, delegation, {
        id: account.id, name: account.label, of: person, forName: resolvedPerson, hosting: false, role: "attending", appointedBy: person, ...(face && { face }),
      });
    } catch (error) {
      if (existing?.id !== delegation.id) await delegations.end(context, delegation.id, "stopped").catch((failure) => log(failure, "Taking back an attending appointment whose agent could not join failed"));
      throw error;
    }
    const existingPlan = await repository.attendeeAgent(context.workspace, meeting.id, person);
    const preparedUpdate = attendingOpts?.update !== undefined ? sanitizeUpdate(attendingOpts.update) : existingPlan?.preparedUpdate;
    await repository.putAttendeeAgent({
      workspace: context.workspace, meeting: meeting.id, person, personName: resolvedPerson,
      agentId: account.id, agentName: account.name, enabled: true,
      ...(preparedUpdate !== undefined ? { preparedUpdate } : {}),
      call: call.id, delegation: delegation.id, updatedAt: now(),
    });
    await ensureAttendeeNotes(context.workspace, call.id, person, { id: account.id, name: account.name }, meeting, preparedUpdate);

    // AGH-191: An attending agent hears the room automatically upon joining without the host turning hearing on,
    // with a visible listening notice shown to everyone in the call (`notes: false`).
    if (policy.hearing !== false) {
      try {
        const hearingAvail = await agents.hearingAvailable?.(context);
        if (!hearingAvail || hearingAvail.state === "ready") {
          const listenCtx: ExecutionContext = source === "policy"
            ? { ...system(context.workspace), actor: { id: person, name: resolvedPerson, kind: "person" } }
            : context;
          await agents.listening(listenCtx, call.id, delegation.id, true, false, { allowGuests: policy.hearingWithGuests !== false });
          await publish(listenCtx, "meet.listening.changed", call.id, { on: true, participant: joinedParticipant.id, by: person, notes: false });
        }
      } catch (error) {
        // Hearing failure never prevents the attending agent from joining or affects the call (AGH-105).
        log(error, "Starting automatic room hearing for an attending agent failed");
      }
    }

    if (existing?.id !== delegation.id) {
      await publish(context, "meet.agent.appointed", call.id, { delegation: delegation.id, account: account.id, by: person, ...(delegation.expiresAt !== undefined && { expiresAt: delegation.expiresAt }) });
    }
    return { delegation, waiting: false };
  }

  /** Configures or cancels sending the caller's personal agent to attend a meeting or running call (AGH-190 to AGH-192). */
  async function setAttendeeAgent(context: ExecutionContext, input: AttendeeSetInput): Promise<{ attending: AttendeeAgentView; delegation?: AgentDelegation }> {
    inPerson(context);
    if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot send an attending agent to a meeting.");
    const { meeting, call } = await place(context, input);
    if (!meeting) throw refused("not_meeting");
    const person = context.actor.id;
    const invited = meeting.host === person || meeting.cohosts.includes(person) || meeting.invitees.includes(person);
    const liveCall = call && !callOver(call.state) ? call : undefined;
    const participant = liveCall ? await calls.participant(context, liveCall.id) : undefined;
    if (!invited && participant?.admission !== "admitted") {
      throw new WorkspaceError("forbidden", "Only invited members can send an attending agent to this meeting.");
    }
    const update = sanitizeUpdate(input.update);
    const resolvedPerson = (await options.memberships?.people(context.workspace, [person]).catch(() => []))?.[0]?.name ?? context.actor.name;

    if (!input.enabled) {
      await repository.removeAttendeeAgent(context.workspace, meeting.id, person);
      if (liveCall) {
        const activeDelegations = await options.delegations()?.inForce(context.workspace, { type: CALL_RESOURCE, id: liveCall.id }) ?? [];
        const ownAttending = activeDelegations.find((d) => d.role === "attendee" && d.appointedBy === person);
        if (ownAttending) {
          const ended = await needs(options.delegations()).end(context, ownAttending.id, "stopped");
          await finished(ended, context, "stopped");
        }
      }
      const cancelled: AttendeeAgentRecord = { workspace: context.workspace, meeting: meeting.id, person, personName: resolvedPerson, enabled: false, updatedAt: now() };
      await events?.publish(context, "meet.attendee.agent.changed", { meeting: meeting.id, ...(liveCall ? { call: liveCall.id } : {}), person, enabled: false }, { subject: meeting.id });
      return { attending: attendeeAgentViewOf(cancelled, true) };
    }

    const policy = await options.policy(context.workspace);
    if (!policy.hosting) throw refused("organization");
    if (policy.attending === false) throw new WorkspaceError("forbidden", attendingForbiddenOrg);
    if (meeting.allowAttendingAgents === false) throw new WorkspaceError("forbidden", attendingForbiddenHost);
    const delegations = options.delegations();
    const allowedByPolicy = await delegations?.mayAppoint?.(context, "attendee");
    if (allowedByPolicy && !allowedByPolicy.allowed) throw refused("organization", allowedByPolicy.because);
    const account = await ownAgent(context.workspace, person);
    if (typeof account === "string") throw refused(account);

    const existing = await repository.attendeeAgent(context.workspace, meeting.id, person);
    const saved: AttendeeAgentRecord = {
      workspace: context.workspace, meeting: meeting.id, person, personName: resolvedPerson,
      agentId: account.id, agentName: account.name, enabled: true,
      ...(update !== undefined ? { preparedUpdate: update } : existing?.preparedUpdate !== undefined && input.update === undefined ? { preparedUpdate: existing.preparedUpdate } : {}),
      ...(liveCall ? { call: liveCall.id } : {}),
      updatedAt: now(),
    };
    await repository.putAttendeeAgent(saved);

    let joinedDelegation: AgentDelegation | undefined;
    // If the call is already running and the person is NOT already admitted in person, join their attending agent now!
    if (liveCall && participant?.admission !== "admitted") {
      const joined = await appointAttending(context, meeting, liveCall, { update: saved.preparedUpdate, source: "consent", person, personName: resolvedPerson });
      joinedDelegation = joined.delegation;
    } else if (liveCall) {
      // Update notes preparedUpdate if agent is already in the call.
      const existingNotes = await repository.attendeeNotes(context.workspace, liveCall.id, person);
      if (existingNotes && saved.preparedUpdate !== undefined) {
        const nextNotes: AttendeeNotesRecord = { ...existingNotes, preparedUpdate: saved.preparedUpdate, updatedAt: now() };
        nextNotes.summary = buildAttendeeSummary(nextNotes);
        await repository.putAttendeeNotes(nextNotes);
      }
    }
    const latest = await repository.attendeeAgent(context.workspace, meeting.id, person) ?? saved;
    await events?.publish(context, "meet.attendee.agent.changed", { meeting: meeting.id, ...(liveCall ? { call: liveCall.id } : {}), person, enabled: true }, { subject: meeting.id });
    return { attending: attendeeAgentViewOf(latest, true), ...(joinedDelegation ? { delegation: joinedDelegation } : {}) };
  }

  /** Reads the caller's own private attending-agent notes (AGH-191, AGH-193). Strictly scoped to `(workspace, actor.id)`. */
  async function getAttendeeNotes(context: ExecutionContext, which: Which): Promise<{ notes?: AttendeeNotesView }> {
    if (!which.call && !which.meeting) throw new WorkspaceError("invalid_input", "Name a call or a meeting.");
    const found = which.call
      ? await repository.attendeeNotes(context.workspace, which.call, context.actor.id)
      : await repository.attendeeNotesByMeeting(context.workspace, which.meeting!, context.actor.id);
    if (!found || found.person !== context.actor.id || found.workspace !== context.workspace) return {};
    return { notes: found };
  }

  async function listAttendeeNotes(context: ExecutionContext, limit = 20): Promise<{ notes: AttendeeNotesView[] }> {
    const rows = await repository.attendeeNotesOfPerson(context.workspace, context.actor.id, limit);
    return { notes: rows.filter((row) => row.person === context.actor.id && row.workspace === context.workspace) };
  }

  async function appoint(context: ExecutionContext, input: Appoint): Promise<Answer> {
    inPerson(context);
    const { meeting, call } = await place(context, input);
    if (input.role === "attending") return appointAttending(context, meeting, call, { ...(input.update !== undefined ? { update: input.update } : {}) });
    if (!meeting) throw refused("not_meeting");
    if (meeting.host !== context.actor.id) throw refused("not_host");
    // Enforce at most one hosting agent per call and no dual role for the same agent account (AGH-025).
    if (call && !callOver(call.state)) {
      const activeInCall = await options.delegations()?.inForce(context.workspace, { type: CALL_RESOURCE, id: call.id }) ?? [];
      const activeHost = activeInCall.find((each) => each.role === "host");
      if (activeHost && activeHost.appointedBy !== context.actor.id) throw refused("another_agent");
      const own = await ownAgent(context.workspace, context.actor.id);
      if (typeof own !== "string" && activeInCall.some((each) => each.agent.id === own.id && each.role !== "host")) {
        throw new WorkspaceError("conflict", "Your agent is already attending this call. Stop its attending appointment before appointing it to host.");
      }
    }
    if (!(await options.policy(context.workspace)).hosting) throw refused("organization");
    if (input.hear) await requireHearing(context);
    if (input.lists) {
      const problems = delegationListProblems(input.lists, offer);
      if (problems.length) throw new WorkspaceError("invalid_input", `The lists cannot be taken: ${problems.join("; ")}.`);
    }
    const existing = await repository.agentAppointment(context.workspace, meeting.id);
    const settings: AgentAppointmentRecord["settings"] = {
      ...existing?.settings, ...(input.lists && { lists: input.lists }), ...(input.hear !== undefined && { hear: input.hear }), ...(input.notes !== undefined && { notes: input.notes }),
    };
    const series = input.series ?? existing?.series ?? false;
    if (series && !meeting.recurrence) throw new WorkspaceError("invalid_input", "Only a meeting that repeats is appointed for as a series.");
    if (call && !callOver(call.state)) {
      const before = await repository.agentAppointmentOfCall(context.workspace, call.id);
      const delegation = await appointTo(context, meeting, call, { series, settings }, "consent");
      if (input.hear) {
        try {
          const policy = await options.policy(context.workspace);
          const agents = needs(options.agents());
          const there = await agents.get(context.workspace, call.id, delegation.id);
          await agents.listening(context, call.id, delegation.id, true, Boolean(settings.notes), { allowGuests: policy.hearingWithGuests !== false });
          if (there) await publish(context, "meet.listening.changed", call.id, { on: true, participant: there.participant.id, by: context.actor.id, notes: Boolean(settings.notes) });
        } catch (error) {
          if (before?.delegation !== delegation.id) {
            const ended = await options.delegations()?.end(context, delegation.id, "stopped").catch(() => undefined);
            if (ended) await finished(ended, context).catch((failure) => log(failure, "Rolling back an appointment whose hearing failed"));
          }
          throw error;
        }
      }
      return { delegation, settings: settingsOf(await repository.agentAppointment(context.workspace, meeting.id)), waiting: false };
    }
    if (input.call) throw new WorkspaceError("conflict", "This call has ended.");
    // Before the call: checked now as far as it can be, so that the host learns here what would stop the agent then.
    const allowed = await mayAppoint(context, meeting, undefined);
    if (!allowed.allowed) throw refused(allowed.reason!, allowed.message);
    await repository.putAgentAppointment({ workspace: context.workspace, meeting: meeting.id, host: meeting.host, state: "waiting", series, settings, revision: (existing?.revision ?? 0) + 1, updatedAt: now() });
    return { settings: settingsOf(await repository.agentAppointment(context.workspace, meeting.id)), waiting: true };
  }

  async function get(context: ExecutionContext, which: Which): Promise<Answer> {
    const { meeting, call } = await place(context, which);
    const appoint = await mayAppoint(context, meeting, call);
    const liveCall = call && !callOver(call.state) ? call : undefined;
    const [allAgents, activeFloor] = liveCall
      ? await Promise.all([
        options.agents()?.list?.(context.workspace, liveCall.id).catch(() => undefined),
        options.agents()?.floor?.(context.workspace, liveCall.id).catch(() => undefined),
      ])
      : [undefined, undefined];
    const agentsList: CallAgentSummary[] | undefined = allAgents?.map(({ delegation, role, appointedBy, participant, state, held, hasFloor }) => ({
      delegation, role, appointedBy, participant, state, held, ...(hasFloor ? { hasFloor } : {}),
    }));
    if (!meeting) return { listening: call?.listening ?? [], ...(agentsList ? { agents: agentsList } : {}), ...(activeFloor ? { floor: activeFloor } : {}), appoint };
    const row = await repository.agentAppointment(context.workspace, meeting.id);
    const current = liveCall ? await inForce(context.workspace, liveCall.id) : undefined;
    const there = current && await options.agents()?.get(context.workspace, liveCall!.id, current.delegation.id);
    return {
      ...(current && { delegation: current.delegation }), ...(there && { participant: there.participant, state: there.state }), listening: call?.listening ?? [],
      ...(agentsList ? { agents: agentsList } : {}), ...(activeFloor ? { floor: activeFloor } : {}),
      // What the host chose is the host's and the co-hosts' to read; everyone reads who hosts and how it stands.
      ...(row && (meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id)) && { settings: settingsOf(row) }), waiting: row?.state === "waiting", appoint,
    };
  }

  async function update(context: ExecutionContext, input: Update): Promise<Answer> {
    inPerson(context);
    const { meeting, call } = await place(context, { call: input.call });
    const current = await inForce(context.workspace, input.call);
    if (!current) throw none();
    if (current.delegation.appointedBy !== context.actor.id) throw new WorkspaceError("forbidden", "Only the one who appointed the agent changes its appointment.");
    if (input.voice !== undefined) {
      const chosen = input.voice.trim();
      if (!chosen) throw new WorkspaceError("invalid_input", "Choose a voice of the workspace's speech model.");
      const normalized = chosen.toLowerCase();
      // No member's voice is offered or imitated (AGH-124, HAT-37).
      const ids = new Set<string>([context.actor.id, current.delegation.appointedBy]);
      if (meeting) {
        ids.add(meeting.host);
        for (const id of meeting.cohosts) ids.add(id);
        for (const id of meeting.invitees) ids.add(id);
      }
      const audience = await options.audiences?.()?.of({ workspace: context.workspace, type: CALL_RESOURCE, id: input.call }).catch(() => undefined);
      if (audience) for (const principal of audience.principals) ids.add(principal.id);
      const people = await options.memberships?.people(context.workspace, [...ids]).catch(() => []) ?? [];
      const blocked = new Set<string>([context.actor.id.toLowerCase(), context.actor.name.trim().toLowerCase()]);
      for (const id of ids) blocked.add(id.toLowerCase());
      for (const person of people) {
        blocked.add(person.id.toLowerCase());
        if (person.name.trim()) blocked.add(person.name.trim().toLowerCase());
      }
      if (blocked.has(normalized)) {
        throw new WorkspaceError("invalid_input", "A voice cannot imitate a member of the organization. Choose a voice of the workspace's speech model.");
      }
    }
    if (input.lists) {
      const problems = delegationListProblems(input.lists, offer);
      if (problems.length) throw new WorkspaceError("invalid_input", `The lists cannot be taken: ${problems.join("; ")}.`);
    }
    // The delegation's revision is the appointment's: the keeper compares it, and raises it for whatever changed.
    const lists = input.lists ?? { free: current.delegation.free, ask: current.delegation.ask, never: current.delegation.never };
    const delegation = await needs(options.delegations()).update(context, current.delegation.id, input.revision, lists);
    const settings = { ...current.row.settings, lists, ...(input.notes !== undefined && { notes: input.notes }), ...(input.voice !== undefined && { voice: input.voice }),
      ...(input.language !== undefined && { language: input.language }), ...(input.quiet !== undefined && { quiet: input.quiet }) };
    const row = { ...current.row, settings, revision: current.row.revision + 1, updatedAt: now() };
    await repository.putAgentAppointment(row);
    // If the agent is already listening, changing `notes` updates the live listening notice and kept transcript immediately (AGH-114).
    if (input.notes !== undefined && call && !callOver(call.state)) {
      const agents = options.agents();
      const there = await agents?.get(context.workspace, input.call, delegation.id);
      if (agents && there && call.listening?.some((entry) => entry.participant === there.participant.id)) {
        const policy = await options.policy(context.workspace);
        await agents.listening(context, input.call, delegation.id, true, input.notes, { allowGuests: policy.hearingWithGuests !== false });
        await publish(context, "meet.listening.changed", input.call, { on: true, participant: there.participant.id, by: context.actor.id, notes: input.notes });
      }
    }
    await publish(context, "meet.agent.updated", input.call, { delegation: delegation.id, account: delegation.agent.id, revision: delegation.revision });
    return { delegation, settings: settingsOf(row), waiting: false };
  }

  /** Turns the hosting agent's hearing of the room on or off (AGH-110, AGH-111). */
  async function listen(context: ExecutionContext, callId: string, on: boolean): Promise<{ listening: ListeningState[] }> {
    inPerson(context);
    const { meeting, call } = await place(context, { call: callId });
    if (!meeting) throw refused("not_meeting");
    if (meeting.host !== context.actor.id) throw new WorkspaceError("forbidden", "Only the meeting's host turns room hearing on or off.");
    if (!call || callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const current = await inForce(context.workspace, callId);
    if (!current) throw none();
    const agents = needs(options.agents());
    const there = await agents.get(context.workspace, callId, current.delegation.id);
    if (!there) throw none();
    const policy = await options.policy(context.workspace);
    if (on) await requireHearing(context);
    const notes = on && Boolean(current.row.settings.notes);
    const listening = await agents.listening(context, callId, current.delegation.id, on, notes, { allowGuests: policy.hearingWithGuests !== false });
    await publish(context, "meet.listening.changed", callId, { on, participant: there.participant.id, by: context.actor.id, notes });
    return { listening };
  }

  /** Whether the caller runs this call: its host or a co-host, in the call or by the meeting. */
  async function runs(context: ExecutionContext, meeting: MeetingRecord | undefined, call: string) {
    if (meeting && (meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id))) return true;
    const participant = await calls.participant(context, call);
    return participant?.admission === "admitted" && hosts(participant.role);
  }

  async function hold(context: ExecutionContext, call: string, held: boolean): Promise<{ state: AgentState }> {
    // Taking over and lifting a hold are a person's, in person: no agent lets itself, or another, host again (AGH-013, AGH-175).
    inPerson(context);
    const { meeting } = await place(context, { call });
    const current = await inForce(context.workspace, call);
    if (!current) throw none();
    if (held ? !await runs(context, meeting, call) : current.delegation.appointedBy !== context.actor.id) {
      throw new WorkspaceError("forbidden", held ? "A host or a co-host of the call takes over from its agent." : "Only the one who appointed the agent lets it host again.");
    }
    const agents = needs(options.agents());
    const before = await agents.get(context.workspace, call, current.delegation.id);
    if (!before) throw none();
    await agents.hold(context.workspace, call, current.delegation.id, held);
    if (before.held !== held) await publish(context, "meet.agent.held", call, { delegation: current.delegation.id, account: current.delegation.agent.id, by: context.actor.id, held });
    return { state: (await agents.get(context.workspace, call, current.delegation.id))?.state ?? (held ? "held" : "idle") };
  }

  async function stop(context: ExecutionContext, which: StopInput): Promise<Answer> {
    inPerson(context);
    const { meeting, call } = await place(context, which);
    if (!meeting) throw none();
    const administrator = context.role === "owner" || context.role === "admin";
    const activeDelegations = call && !callOver(call.state)
      ? await options.delegations()?.inForce(context.workspace, { type: CALL_RESOURCE, id: call.id }) ?? []
      : [];
    // Stopping an attending agent explicitly by delegation id or role: "attending" (AGH-025).
    if (which.role === "attending" || (which.delegation && activeDelegations.some((d) => d.id === which.delegation && d.role === "attendee"))) {
      if (!call || callOver(call.state)) throw none();
      const target = which.delegation
        ? activeDelegations.find((d) => d.id === which.delegation && d.role === "attendee")
        : activeDelegations.find((d) => d.role === "attendee" && d.appointedBy === context.actor.id);
      if (!target) throw none();
      if (target.appointedBy !== context.actor.id && !administrator && !await runs(context, meeting, call.id)) {
        throw new WorkspaceError("forbidden", "Only the person who sent the attending agent, a host of the call or an administrator stops it.");
      }
      const ended = await needs(options.delegations()).end(context, target.id, "stopped");
      await finished(ended, context);
      return { delegation: ended, waiting: false };
    }
    const current = call && !callOver(call.state) ? await inForce(context.workspace, call.id) : undefined;
    if (!current) {
      // Nothing is in force: an appointment that waits for the meeting's next call is taken back by its host.
      const row = await repository.agentAppointment(context.workspace, meeting.id);
      if (row?.state !== "waiting") throw none();
      if (row.host !== context.actor.id && !administrator) throw new WorkspaceError("forbidden", "Only the meeting's host takes back the appointment.");
      await repository.removeAgentAppointment(context.workspace, meeting.id);
      return { waiting: false };
    }
    if (current.delegation.appointedBy !== context.actor.id && !administrator && !await runs(context, meeting, call!.id)) {
      throw new WorkspaceError("forbidden", "The one who appointed the agent, a host of the call or an administrator stops it.");
    }
    // The delegation's end is what refuses the agent's next act; its leaving the call follows in this same request.
    const ended = await needs(options.delegations()).end(context, current.delegation.id, "stopped");
    await finished(ended, context);
    return { delegation: ended, waiting: false };
  }

  /** Grants or releases the speaking floor among agents in a call (AGH-025). */
  async function setFloor(context: ExecutionContext, input: FloorInput): Promise<{ floor?: CallAgentFloor }> {
    const { meeting, call } = await place(context, { call: input.call });
    if (!call || callOver(call.state)) throw new WorkspaceError("conflict", "This call has ended.");
    const agents = needs(options.agents());
    const current = await inForce(context.workspace, input.call);
    const isMarkedHostingAgent = Boolean(
      current
      && appointmentMark(context) === current.delegation.id
      && context.actor.agent?.id === current.delegation.agent.id
      && context.actor.id === current.delegation.appointedBy,
    );
    if (isMarkedHostingAgent) {
      const hostPlace = await agents.get(context.workspace, input.call, current!.delegation.id);
      if (!hostPlace || hostPlace.held) {
        throw new WorkspaceError("forbidden", "A host took over from this agent, so it cannot manage the speaking floor.");
      }
    } else {
      inPerson(context);
      if (!await runs(context, meeting, input.call)) {
        throw new WorkspaceError("forbidden", "Only a host, co-host or the hosting agent can manage the speaking floor.");
      }
    }
    let nextFloor: CallAgentFloor | undefined;
    if (input.release || !input.delegation) {
      nextFloor = await agents.releaseFloor?.(context.workspace, input.call, input.delegation);
    } else {
      const inForceAll = await needs(options.delegations()).inForce(context.workspace, { type: CALL_RESOURCE, id: input.call });
      const target = inForceAll.find((d) => d.id === input.delegation);
      if (!target) throw new WorkspaceError("not_found", "There is no active agent appointment with that id in this call.");
      nextFloor = await agents.grantFloor?.(context.workspace, input.call, target.id, context.actor.id);
    }
    await publish(context, "meet.agent.floor.changed", input.call, {
      ...(nextFloor ? { delegation: nextFloor.delegation, participant: nextFloor.participant, role: nextFloor.role } : {}),
      by: context.actor.id,
    });
    return { ...(nextFloor ? { floor: nextFloor } : {}) };
  }

  /** A meeting's call started: waiting hosting appointment and planned attending agents join automatically (MA1, MA10). */
  async function started(workspace: string, call: string, meetingId: string) {
    const meeting = await repository.meeting(workspace, meetingId);
    if (!meeting) return;
    const row = await repository.agentAppointment(workspace, meetingId);
    const plans = (await repository.attendeeAgents(workspace, meetingId)).filter((entry) => entry.enabled);
    const calendarAttending = await options.calendarEvents?.()?.attendingAgents?.(workspace, meeting.host, { type: MEETING_CALLS, id: meetingId }, now()).catch(() => []) ?? [];
    const hasWaitingHost = Boolean(row && row.state === "waiting");
    if (!hasWaitingHost && !plans.length && !calendarAttending.length) return;

    // The notice may come before the call's own transaction is committed: it is looked for again for a moment.
    let view = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId });
    for (let tries = 0; view?.id !== call && tries < 10; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      view = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId });
    }
    if (view?.id !== call) return;
    const sys = system(workspace);
    const policy = await options.policy(workspace);

    if (hasWaitingHost && row) {
      // A host who is no longer the host appointed nobody for this call.
      if (meeting.host !== row.host) {
        await repository.removeAgentAppointment(workspace, meetingId);
      } else if (policy.hosting) {
        const delegation = await appointTo(sys, meeting, view, { series: row.series, settings: row.settings }, "policy");
        if (row.settings.hear) {
          try {
            if ((await hearingAvailability(sys)).state === "ready") {
              const agents = options.agents();
              const there = await agents?.get(workspace, call, delegation.id);
              if (agents && there) {
                await agents.listening(sys, call, delegation.id, true, Boolean(row.settings.notes), { allowGuests: policy.hearingWithGuests !== false });
                await publish(sys, "meet.listening.changed", call, { on: true, participant: there.participant.id, by: meeting.host, notes: Boolean(row.settings.notes) });
              }
            }
          } catch (error) { log(error, "Starting room hearing for a waiting appointment failed"); }
        }
      }
    }

    // MA10 (AGH-190): Auto-join planned attending agents from Meet plans and linked Calendar "Send my agent" RSVPs.
    if (policy.hosting && policy.attending !== false && meeting.allowAttendingAgents !== false) {
      const merged = new Map<string, { person: string; update?: string; personName?: string }>();
      for (const entry of calendarAttending) merged.set(entry.person, { person: entry.person, ...(entry.update ? { update: entry.update } : {}) });
      for (const plan of plans) merged.set(plan.person, { person: plan.person, ...(plan.preparedUpdate ? { update: plan.preparedUpdate } : {}), ...(plan.personName ? { personName: plan.personName } : {}) });
      if (merged.size > 0) {
        const candidateIds = [...merged.keys()];
        const roles = await options.memberships?.roles?.(workspace, candidateIds).catch(() => undefined);
        const people = new Map((await options.memberships?.people(workspace, candidateIds).catch(() => []) ?? []).map((p) => [p.id, p.name]));
        for (const candidate of merged.values()) {
          if (roles && (!roles.has(candidate.person) || roles.get(candidate.person) === "guest")) continue;
          // Do not join if the invitee themselves is already admitted in the call.
          const selfCtx: ExecutionContext = { workspace, actor: { id: candidate.person, name: people.get(candidate.person) ?? candidate.person, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
          const alreadyIn = await calls.participant(selfCtx, call).catch(() => undefined);
          if (alreadyIn?.admission === "admitted") continue;
          await appointAttending(sys, meeting, view, {
            update: candidate.update, source: "policy", person: candidate.person, personName: candidate.personName ?? people.get(candidate.person),
          }).catch((error) => log(error, `Auto-joining attending agent for ${candidate.person} failed`));
        }
      }
    }
  }

  /** Ends the appointment(s) of a call for a reason that is not a person's stop. */
  async function ends(workspace: string, call: string, reason: "place_ended" | "appointer_left") {
    const delegations = options.delegations();
    if (!delegations) return;
    if (reason === "place_ended") {
      const all = await delegations.inForce(workspace, { type: CALL_RESOURCE, id: call });
      for (const each of all) {
        const ended = await delegations.end(system(workspace), each.id, reason).catch(() => undefined);
        if (ended) await finished(ended);
      }
      return;
    }
    const row = await repository.agentAppointmentOfCall(workspace, call);
    if (!row?.delegation) return;
    const ended = await delegations.end(system(workspace), row.delegation, reason);
    await finished(ended);
  }

  /** Turns hearing off for ALL listening agents (hosting and attending) when a guest joins a call whose organization forbids hearing with guests present (AGH-030, AGH-110, AGH-191). */
  async function guestJoined(workspace: string, callId: string) {
    const policy = await options.policy(workspace);
    if (policy.hearingWithGuests !== false) return;
    const agents = options.agents();
    const delegations = options.delegations();
    if (!agents || !delegations) return;
    const active = await delegations.inForce(workspace, { type: CALL_RESOURCE, id: callId });
    if (!active.length) return;
    const hostRow = await repository.agentAppointmentOfCall(workspace, callId);
    const sys = system(workspace);
    for (const d of active) {
      const there = await agents.get(workspace, callId, d.id).catch(() => undefined);
      if (!there) continue;
      const meetingId = hostRow?.meeting ?? (await repository.attendeeAgentByCall(workspace, callId, d.appointedBy))?.meeting;
      if (!meetingId) continue;
      const running = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId }).catch(() => undefined);
      if (running?.id !== callId || !running.listening?.some((entry) => entry.participant === there.participant.id)) continue;
      await agents.listening(sys, callId, d.id, false, false);
      await publish(sys, "meet.listening.changed", callId, { on: false, participant: there.participant.id, by: d.appointedBy, notes: false });
    }
  }

  /** AGH-193, HAT-67: When an invitee joins the call in person, their attending agent leaves cleanly and delivers its notes. */
  async function personJoined(workspace: string, callId: string, user: string) {
    const delegations = options.delegations();
    if (!delegations) return;
    const active = await delegations.inForce(workspace, { type: CALL_RESOURCE, id: callId });
    const ownAttending = active.filter((d) => d.role === "attendee" && d.appointedBy === user && d.agent.id !== user);
    for (const d of ownAttending) {
      pendingLeaveReason.set(d.id, "person_joined");
      const ended = await delegations.end(system(workspace), d.id, "stopped").catch(() => undefined);
      if (ended) await finished(ended, undefined, "person_joined");
    }
  }

  /** Notes any relevant in-call chat messages posted by humans for active attending agents (AGH-191). */
  async function onMessagePosted(_context: ExecutionContext, callId: string, message: MessageRecord) {
    if (message.byAgent) return;
    const delegations = options.delegations();
    if (!delegations) return;
    const active = (await delegations.inForce(message.workspace, { type: CALL_RESOURCE, id: callId })).filter((d) => d.role === "attendee");
    if (!active.length) return;
    const people = new Map((await options.memberships?.people(message.workspace, active.map((d) => d.appointedBy)).catch(() => []) ?? []).map((p) => [p.id, p.name]));
    for (const d of active) {
      const personName = people.get(d.appointedBy) ?? d.appointedBy;
      const kind = classifyAttendeeUtterance(message.text, personName, d.agent.name);
      if (!kind) continue;
      await recordAttendeeNoteItem(message.workspace, callId, d.appointedBy, d.id, {
        kind, speaker: message.authorName, text: message.text, at: message.at,
      }).catch((error) => log(error, "Recording attending agent note from message failed"));
    }
  }

  /** What Meet does about what happened elsewhere. Failures are logged: an agent never holds up a call (AGH-105). */
  function observe(event: EventEnvelope) {
    const data = event.data as { call?: string; origin?: string; originId?: string; meeting?: string; role?: string; user?: string };
    const work = event.type === "rtc.call.created" && data.origin === MEETING_CALLS && data.call && data.originId ? started(event.workspace, data.call, data.originId)
      : event.type === "rtc.call.ended" && data.call ? ends(event.workspace, data.call, "place_ended")
      : event.type === "rtc.participant.admitted" && data.call ? Promise.all([
        data.role === "guest" ? guestJoined(event.workspace, data.call) : Promise.resolve(),
        data.user ? personJoined(event.workspace, data.call, data.user) : Promise.resolve(),
      ])
      : event.type === "meet.meeting.changed" && data.meeting ? hostChanged(event.workspace, data.meeting) : undefined;
    void work?.catch((error) => log(error, `Following ${event.type} for a meeting's agent failed`));
  }
  async function hostChanged(workspace: string, meetingId: string) {
    const meeting = await repository.meeting(workspace, meetingId);
    if (!meeting) return;
    // If the host disabled attending agents on this meeting, dismiss any active attending agents at once (AGH-190, HAT-67).
    if (meeting.allowAttendingAgents === false) {
      const running = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId }).catch(() => undefined);
      if (running && !callOver(running.state)) {
        const delegations = options.delegations();
        const active = await delegations?.inForce(workspace, { type: CALL_RESOURCE, id: running.id }) ?? [];
        for (const d of active.filter((each) => each.role === "attendee")) {
          pendingLeaveReason.set(d.id, "disallowed");
          const ended = await delegations!.end(system(workspace), d.id, "stopped").catch(() => undefined);
          if (ended) await finished(ended, undefined, "disallowed");
        }
      }
    }
    const row = await repository.agentAppointment(workspace, meetingId);
    if (!row || meeting.host === row.host) return;
    // Whoever appointed is no longer the host: the appointment ends with their standing (AGH-004).
    if (row.state === "appointed" && row.call) await ends(workspace, row.call, "appointer_left");
    else await repository.removeAgentAppointment(workspace, meetingId);
  }

  const definitions = callAgentCapabilities;
  const capabilities: Capability[] = [
    { definition: definitions.appoint, run: (input, context) => appoint(context, input as Appoint) },
    { definition: definitions.get, run: (input, context) => get(context, input as Which) },
    { definition: definitions.update, run: (input, context) => update(context, input as Update) },
    { definition: definitions.hold, run: (input, context) => hold(context, (input as { call: string }).call, true) },
    { definition: definitions.resume, run: (input, context) => hold(context, (input as { call: string }).call, false) },
    { definition: definitions.stop, run: (input, context) => stop(context, input as StopInput) },
    { definition: definitions.floor, run: (input, context) => setFloor(context, input as FloorInput) },
    { definition: definitions.listen, availability: hearingAvailability, run: (input, context) => listen(context, (input as { call: string; on: boolean }).call, (input as { call: string; on: boolean }).on) },
    { definition: definitions.attendeeSet, run: (input, context) => setAttendeeAgent(context, input as AttendeeSetInput) },
    { definition: definitions.attendeeNotesGet, run: (input, context) => getAttendeeNotes(context, input as Which) },
    { definition: definitions.attendeeNotesList, run: (input, context) => listAttendeeNotes(context, (input as { limit?: number }).limit) },
  ];

  /** Port for Copilot's attending-agent loop and Meet's speech guard (MA10). */
  const attendeeNotesPort: CallAttendeeNotes = {
    async preparedUpdate(workspace, callId, person) {
      const plan = await repository.attendeeAgentByCall(workspace, callId, person);
      const meeting = plan ? await repository.meeting(workspace, plan.meeting) : undefined;
      const personName = plan?.personName ?? (await options.memberships?.people(workspace, [person]).catch(() => []))?.[0]?.name ?? person;
      if (!plan) return { personName };
      return {
        ...(plan.preparedUpdate !== undefined ? { update: plan.preparedUpdate } : {}),
        personName,
        meeting: plan.meeting,
        ...(meeting?.title ? { meetingTitle: meeting.title } : {}),
      };
    },
    recordNoteItem: recordAttendeeNoteItem,
    markSpokeUpdate: markAttendeeSpokeUpdate,
    finalizeNotes: finalizeAttendeeNotes,
  };

  /** Port for Calendar to sync "Send my agent" RSVPs with a linked Meet meeting (MA10). */
  const attendeeSyncPort: MeetAttendeeSync = {
    async meetingAllowance(workspace, meetingId) {
      const policy = await options.policy(workspace);
      if (!policy.hosting) return { allowed: false, reason: refusals.organization };
      if (policy.attending === false) return { allowed: false, reason: attendingForbiddenOrg };
      const meeting = await repository.meeting(workspace, meetingId);
      if (!meeting) return { allowed: false, reason: "This meeting is unavailable." };
      if (meeting.allowAttendingAgents === false) return { allowed: false, reason: attendingForbiddenHost };
      return { allowed: true };
    },
    async syncFromEvent(context, input) {
      try {
        const res = await setAttendeeAgent(context, { meeting: input.meeting, enabled: input.enabled, ...(input.update !== undefined ? { update: input.update } : {}) });
        return { allowed: true, ...(res.attending.agentName ? { agentName: res.attending.agentName } : {}) };
      } catch (error) {
        return { allowed: false, reason: error instanceof Error ? error.message : "Sending an attending agent is not allowed for this meeting." };
      }
    },
  };

  return {
    capabilities, observe, finished, appoint, get, update, hold, stop, setFloor, listen, setAttendeeAgent, getAttendeeNotes, listAttendeeNotes, onMessagePosted,
    attendeeNotesPort, attendeeSyncPort,
    async activeAppointment(workspace: string, call: string) {
      const current = await inForce(workspace, call);
      if (!current) return undefined;
      const meeting = await repository.meeting(workspace, current.row.meeting);
      return { ...current, ...(meeting ? { meeting } : {}) };
    },
    /** What the delegations ask of the place's module: why a call's appointment no longer holds, and who else may stop it. */
    rules: {
      place: "rtc.call" as const,
      async ended(delegation: AgentDelegation) {
        if (delegation.role === "attendee") {
          const there = await options.agents()?.get(delegation.workspace, delegation.place.id, delegation.id).catch(() => undefined);
          return there ? undefined : "place_ended" as const;
        }
        const row = await repository.agentAppointmentOfCall(delegation.workspace, delegation.place.id);
        if (!row || row.delegation !== delegation.id) return undefined;
        const meeting = await repository.meeting(delegation.workspace, row.meeting);
        if (!meeting || meeting.host !== delegation.appointedBy) return "appointer_left" as const;
        const running = await calls.running(delegation.workspace, { type: MEETING_CALLS, id: row.meeting });
        return running?.id === delegation.place.id ? undefined : "place_ended" as const;
      },
      async mayStop(context: ExecutionContext, delegation: AgentDelegation) {
        const row = await repository.agentAppointmentOfCall(delegation.workspace, delegation.place.id);
        if (row) {
          return runs(context, await repository.meeting(delegation.workspace, row.meeting), delegation.place.id).catch((error) => { if (isWorkspaceError(error)) return false; throw error; });
        }
        if (delegation.role === "attendee") {
          return runs(context, undefined, delegation.place.id).catch((error) => { if (isWorkspaceError(error)) return false; throw error; });
        }
        return false;
      },
      async name(delegation: AgentDelegation, reader: ExecutionContext) {
        const row = await repository.agentAppointmentOfCall(delegation.workspace, delegation.place.id);
        const meeting = row && await repository.meeting(delegation.workspace, row.meeting);
        if (!meeting) return undefined;
        const user = reader.actor.id, administrator = reader.role === "owner" || reader.role === "admin";
        if (!(administrator || meeting.host === user || meeting.cohosts.includes(user) || meeting.invitees.includes(user))) return undefined;
        return meeting.title || meeting.code;
      },
    },
    /** The longest a hosting appointment lasts when no setting says: 24 hours, Google Meet's longest meeting (AGH-003). */
    defaultMinutes: CALL_AGENT_DEFAULTS.hostingMinutes,
  };
}
export type MeetAgent = ReturnType<typeof meetAgent>;
