import { randomUUID } from "node:crypto";
import { delegationListProblems, namesAgent, personInPerson, RULING_ORDER, startingLists, type AgentDelegation, type DelegationLists, type ListedRuling } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver, hosts, type CallAgentRole, type CallView, type ListeningState, type ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS, CALL_ATTEND_DEFAULTS, CALL_ROLE_ACTS, callAgentCapabilities, type AgentState, type AppointRefusal, type AttendeeAgentView, type AttendeeLeaveReason, type AttendeeNoteItem, type AttendeeNoteKind, type AttendeeNotesView, type CallActPolicy, type CallAgentAdmitRule, type CallAgentFloor, type CallAgentSettings, type CallAgentSummary, type CallHostActNotice, type CallPendingConfirmation, type HostActKind, type MayAppoint } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { appointmentMark, withAppointment, type AgentDelegations, type DelegationPolicy, type HostAct, type HostActs } from "@open-workspace/server-core/agent-delegations";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { AgentAccount, AgentAccounts } from "@open-workspace/server-core/agents";
import type { AttendeeNotesDelivery, CallAgents, CallAttendeeNotes } from "@open-workspace/server-core/call-agents";
import type { CallRestrictionNotice, Calls, MeetAttendeeSync, OriginEvents } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import { isModelConfigured, NO_MODEL_CONFIGURED_REASON } from "@open-workspace/server-core/models";
import type { DecisionIdentityPort } from "@open-workspace/server-core/decisions";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Requests } from "@open-workspace/server-core/requests";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { Skills } from "@open-workspace/server-core/skills";
import { BUILTIN_ROLE_SKILLS, type ActivitySkillRef, type RoleSkillSummary } from "@open-workspace/core/skills";
import { LIVE_CAPTIONS_USE } from "./captions.ts";
import type { AgentActRecord, AgentAppointmentRecord, AttendeeAgentRecord, AttendeeNotesRecord, MeetingRecord, MessageRecord, MeetRepository } from "./repository.ts";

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
  registry?(): Pick<CapabilityRegistry, "execute"> | undefined;
  requests?(): Pick<Requests, "get" | "list"> | undefined;
  delegationPolicy?(): DelegationPolicy | undefined;
  notifications?: Pick<Notifications, "notify">;
  skills?(): Pick<Skills, "forRole" | "roleOptions"> | undefined;
  calendarEvents?(): OriginEvents | undefined;
  notesDelivery?(): AttendeeNotesDelivery | undefined;
  decisionIdentity?(): DecisionIdentityPort | undefined;
  memberships?: Pick<Memberships, "people" | "roles">;
  events?: Pick<Events, "publish">;
  /** Whether the organization allows guests in meetings (RTC-022). */
  guestsAllowed?(workspace: string): Promise<boolean>;
  /** Whether the organization lets agents host, attend and hear meetings, and for how long at the most. */
  policy(workspace: string): Promise<{ hosting: boolean; attending?: boolean; minutes: number; hearing?: boolean; hearingWithGuests?: boolean }>;
  onRevoked?(workspace: string, meeting: string, call: string, host: string, reason: string): void | Promise<void>;
  onAppointed?(workspace: string, call: string): void | Promise<void>;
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
  skill?: ActivitySkillRef;
  availableSkills?: RoleSkillSummary[];
  waiting?: boolean;
  appoint?: MayAppoint;
  pending?: CallPendingConfirmation[];
  activity?: CallHostActNotice[];
  actPolicies?: CallActPolicy[];
}
type Which = { call?: string; meeting?: string };
type StopInput = Which & { delegation?: string; role?: CallAgentRole };
type Appoint = Which & { role?: CallAgentRole; update?: string; series?: boolean; hear?: boolean; notes?: boolean; admitRule?: CallAgentAdmitRule; attendance?: boolean; reviewBeforePost?: boolean; minutesShare?: "viewer" | "commenter" | "editor"; lists?: DelegationLists; skill?: string; instructions?: string };
type AttendeeSetInput = Which & { enabled: boolean; update?: string };
type Update = { call: string; revision: number; lists?: DelegationLists; notes?: boolean; voice?: string; language?: string; quiet?: boolean; admitRule?: CallAgentAdmitRule; attendance?: boolean; reviewBeforePost?: boolean; minutesShare?: "viewer" | "commenter" | "editor"; skill?: string; instructions?: string };
type FloorInput = { call: string; delegation?: string; release?: boolean };

export function meetAgent(options: MeetAgentOptions) {
  const { repository, calls, events, log, now = Date.now } = options;
  const currentOffer = () => {
    const registered = options.hostActs?.()?.of("host");
    return registered?.length ? registered : offer;
  };
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  const publish = (context: ExecutionContext, type: string, call: string, data: Record<string, unknown>) => events?.publish(context, type, { call, ...data }, { subject: call });
  const needs = <T>(port: T | undefined): T => port ?? (() => { throw refused("not_installed"); })();
  const settingsOf = (row: AgentAppointmentRecord | undefined): CallAgentSettings | undefined => row && {
    series: row.series, ...(row.settings.notes !== undefined && { notes: row.settings.notes }), ...(row.settings.voice !== undefined && { voice: row.settings.voice }),
    ...(row.settings.language !== undefined && { language: row.settings.language }), ...(row.settings.quiet !== undefined && { quiet: row.settings.quiet }),
    ...(row.settings.admitRule !== undefined && { admitRule: row.settings.admitRule }), ...(row.settings.attendance !== undefined && { attendance: row.settings.attendance }),
    ...(row.settings.reviewBeforePost !== undefined && { reviewBeforePost: row.settings.reviewBeforePost }),
    ...(row.settings.minutesShare !== undefined && { minutesShare: row.settings.minutesShare }),
    ...(row.settings.skill ? { skill: row.settings.skill } : {}), ...(row.settings.instructions ? { instructions: row.settings.instructions } : {}),
  };

  /** Validates an explicitly chosen hosting skill against this organization's selectable host skills (AGH-021). */
  async function validateSkill(workspace: string, chosen: string | undefined): Promise<string | undefined> {
    if (chosen === undefined) return undefined;
    const trimmed = chosen.trim();
    if (!trimmed) return "";
    const skills = options.skills?.();
    if (!skills?.forRole) {
      if (trimmed === BUILTIN_ROLE_SKILLS.host.id) return trimmed;
      throw new WorkspaceError("not_found", "There is no such hosting skill in this organization.");
    }
    const found = await skills.forRole(workspace, "host", trimmed);
    if (!found) throw new WorkspaceError("not_found", "There is no such hosting skill in this organization.");
    return found.id;
  }

  async function resolvedSkillRef(workspace: string, skillId?: string): Promise<ActivitySkillRef> {
    const skills = options.skills?.();
    const resolved = skills?.forRole
      ? (await skills.forRole(workspace, "host", skillId).catch(() => undefined)) ?? (await skills.forRole(workspace, "host").catch(() => undefined))
      : undefined;
    if (resolved) return { id: resolved.id, name: resolved.name, source: resolved.source };
    return { id: BUILTIN_ROLE_SKILLS.host.id, name: BUILTIN_ROLE_SKILLS.host.name, source: "workspace" };
  }

  /** Builds a marked ExecutionContext for the appointed hosting agent in its call. */
  async function agentContext(workspace: string, delegation: AgentDelegation, idempotencyKey?: string): Promise<ExecutionContext> {
    const person = (await options.memberships?.people(workspace, [delegation.appointedBy]).catch(() => []))?.[0];
    const role = (await options.memberships?.roles?.(workspace, [delegation.appointedBy]).catch(() => undefined))?.get(delegation.appointedBy);
    const account = await options.accounts()?.forPerson(workspace, delegation.appointedBy).catch(() => undefined);
    const label = account?.label ?? `${delegation.agent.name} · ${person?.name ?? delegation.appointedBy}'s agent`;
    return withAppointment({
      workspace,
      ...(role ? { role } : {}),
      actor: { id: delegation.appointedBy, name: person?.name ?? delegation.appointedBy, kind: "person", agent: { id: delegation.agent.id, name: label, onItsOwn: true } },
      scopes: ["read", "write"],
      channel: "mcp",
      requestId: randomUUID(),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, delegation);
  }

  /**
   * Guard for `rtc.participant.admit` (AGH-172, HAT-56):
   * - Hard invariant: the agent NEVER turns anyone away (`admit !== true` -> `"never"`).
   * - Respects meeting policy (`RTC-022`: never admits a guest when guests are disabled).
   * - Admits without asking (`"free"`) when the waiting participant matches the host's admission rule
   *   (invited, organization member, or named guest); asks the host (`"ask"`) otherwise.
   */
  const admitGuard: NonNullable<HostAct["guard"]> = async (input, context, delegation) => {
    if (input.admit !== true) return "never";
    const callId = typeof input.call === "string" ? input.call : undefined;
    const participantId = typeof input.participant === "string" ? input.participant : undefined;
    if (!callId || !participantId) return "ask";
    const row = await repository.agentAppointmentOfCall(delegation.workspace, callId);
    if (!row || row.delegation !== delegation.id) return "never";
    const meeting = await repository.meeting(delegation.workspace, row.meeting);
    if (!meeting) return "never";
    const participants = await calls.participants?.(context, callId).catch(() => undefined);
    const target = participants?.find((each) => each.id === participantId);
    if (!target || target.admission !== "waiting") return "ask";
    // Never admit someone the meeting's or organization's policy refuses (RTC-022).
    const guestsAllowed = options.guestsAllowed ? await options.guestsAllowed(delegation.workspace).catch(() => true) : true;
    const orgRole = (await options.memberships?.roles?.(delegation.workspace, [target.user.id]).catch(() => undefined))?.get(target.user.id);
    const isGuest = target.role === "guest" || orgRole === "guest";
    if (isGuest && (!meeting.guests || !guestsAllowed)) return "never";
    const rule: CallAgentAdmitRule = { invited: true, organization: true, ...row.settings.admitRule };
    const isInvited = meeting.host === target.user.id || meeting.cohosts.includes(target.user.id) || meeting.invitees.includes(target.user.id);
    if (rule.invited !== false && isInvited) return "free";
    const isOrgMember = !isGuest && orgRole !== undefined;
    if (rule.organization !== false && isOrgMember) return "free";
    const named = (rule.namedGuests ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (named.length && (named.includes(target.user.id.toLowerCase()) || (target.user.name && named.includes(target.user.name.trim().toLowerCase())))) {
      return "free";
    }
    return "ask";
  };

  /** Evaluates a waiting-room participant under the active hosting appointment (AGH-172, HAT-56). */
  async function handleWaiting(workspace: string, callId: string, participantId: string) {
    const registry = options.registry?.();
    if (!registry) return;
    const current = await inForce(workspace, callId);
    if (!current || current.delegation.never.includes("rtc.participant.admit")) return;
    const there = await options.agents()?.get(workspace, callId, current.delegation.id).catch(() => undefined);
    if (!there || there.held) return;
    const acting = await agentContext(workspace, current.delegation);
    const participants = await calls.participants?.(acting, callId).catch(() => undefined);
    const target = participants?.find((each) => each.id === participantId && each.admission === "waiting");
    if (!target) return;
    try {
      await registry.execute("rtc.participant.admit", { call: callId, participant: participantId, admit: true }, acting);
    } catch (error) {
      // If the guard asked the host (stranger / external guest), the pipeline created the AP3 confirmation request.
      const body = isWorkspaceError(error) ? error.toBody() : undefined;
      const waitingReq = (body?.detail as { request?: { id?: string; state?: string } } | undefined)?.request;
      if (waitingReq?.id && waitingReq.state === "waiting") {
        await options.agents()?.state(workspace, callId, current.delegation.id, "waiting").catch(() => undefined);
        const meeting = await repository.meeting(workspace, current.row.meeting).catch(() => undefined);
        await options.notifications?.notify(acting, {
          recipients: [current.delegation.appointedBy], includeActor: true, app: "meet", category: "reminder",
          key: `meet.agent.waiting:${callId}:${participantId}`,
          link: meeting ? `/meet/${meeting.code}` : `/meet/call/${callId}`,
          title: { id: "meet.notify.waitingGuest", params: { name: target.user.name, agent: acting.actor.agent?.name ?? current.delegation.agent.name } },
        }).catch(() => undefined);
      }
    }
  }

  /** Enables attendance tracking automatically when the host's appointment rule enables it (AGH-174). */
  async function enableAttendanceIfConfigured(workspace: string, callId: string, meetingId: string, delegation: AgentDelegation) {
    const registry = options.registry?.();
    if (!registry) return;
    const acting = await agentContext(workspace, delegation);
    try {
      const current = await registry.execute("meet.attendance.get", { meeting: meetingId, call: callId }, acting) as { enabled?: boolean; version?: number };
      if (!current?.enabled && typeof current?.version === "number") {
        await registry.execute("meet.attendance.set", { meeting: meetingId, call: callId, enabled: true, expectedVersion: current.version }, acting);
      }
    } catch (error) {
      log(error, "Enabling attendance tracking for a hosting agent failed");
    }
  }

  const executingApprovals = new Set<string>();
  /** Executes a pending host-act confirmation once the host approves it (AGH-171, HAT-58, HAT-59). */
  async function executeApprovedRequest(workspace: string, requestId: string, askerId: string) {
    if (executingApprovals.has(requestId)) return;
    const requests = options.requests?.(), registry = options.registry?.(), delegations = options.delegations();
    if (!requests || !registry || !delegations) return;
    executingApprovals.add(requestId);
    try {
      const reader: ExecutionContext = { workspace, actor: { id: askerId, name: askerId, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: randomUUID() };
      const req = await requests.get(reader, requestId).catch(() => undefined);
      if (!req || req.kind !== "confirmation" || req.state !== "approved" || req.usedAt !== undefined || !req.capability || !req.input) return;
      const callId = typeof req.input.call === "string" ? req.input.call : undefined;
      if (!callId) return;
      const current = await inForce(workspace, callId);
      if (!current || current.delegation.appointedBy !== askerId) return;
      const bound = await delegations.boundRequests?.(workspace, current.delegation.id) ?? [];
      if (!bound.includes(requestId)) return;
      const there = await options.agents()?.get(workspace, callId, current.delegation.id).catch(() => undefined);
      if (!there || there.held) return;
      const acting = await agentContext(workspace, current.delegation);
      await registry.execute(req.capability, req.input, acting);
      await restoreAgentState(workspace, callId, current.delegation.id);
    } catch (error) {
      log(error, `Executing approved host-act request ${requestId} failed`);
    } finally {
      executingApprovals.delete(requestId);
    }
  }

  async function restoreAgentState(workspace: string, callId: string, delegationId: string) {
    const agents = options.agents();
    if (!agents) return;
    const there = await agents.get(workspace, callId, delegationId).catch(() => undefined);
    if (!there || there.held || there.state !== "waiting") return;
    const running = await calls.get(system(workspace), callId).catch(() => undefined);
    const listens = Boolean(running?.listening?.some((entry) => entry.participant === there.participant.id));
    await agents.state(workspace, callId, delegationId, listens ? "listening" : "idle").catch(() => undefined);
  }

  /**
   * Persists a private agent restriction notice (mute/restrict) and sends a private notification to the affected
   * participant without publishing private details on call-wide SSE events (AGH-173, AGH-176, HAT-57).
   */
  async function recordPrivateRestriction(notice: CallRestrictionNotice) {
    if (!notice.byAgent || !notice.stopped.length) return;
    const current = await repository.agentAppointmentOfCall(notice.workspace, notice.call);
    const delegationId = notice.byAgent.delegation ?? current?.delegation ?? "";
    if (!delegationId) return;
    const action: HostActKind = notice.stopped.includes("audio") ? "mute" : "restrict";
    const record: AgentActRecord = {
      id: `act-${randomUUID()}`,
      workspace: notice.workspace,
      call: notice.call,
      delegation: delegationId,
      action,
      capability: "rtc.participant.restrict",
      agent: { id: notice.byAgent.id, name: notice.byAgent.name, of: notice.byAgent.of, ofName: notice.byAgent.ofName },
      target: { participant: notice.target, user: notice.targetUser, name: notice.targetName },
      ...(notice.reason ? { reason: notice.reason } : {}),
      private: true,
      recipient: notice.targetUser,
      at: now(),
    };
    await repository.putAgentAct(record);
    if (action === "mute") {
      const meeting = current ? await repository.meeting(notice.workspace, current.meeting).catch(() => undefined) : undefined;
      await options.notifications?.notify(system(notice.workspace), {
        recipients: [notice.targetUser], includeActor: true, app: "meet", category: "reminder",
        key: `meet.agent.muted:${record.id}`,
        link: meeting ? `/meet/${meeting.code}` : `/meet/call/${notice.call}`,
        title: notice.reason
          ? { id: "meet.notify.agentMuted", params: { agent: record.agent.name, reason: notice.reason } }
          : { id: "meet.notify.agentMutedDefault", params: { agent: record.agent.name } },
      }).catch(() => undefined);
    }
  }

  /** Persists and broadcasts a non-private agent-attributed host-act notice (AGH-176, HAT-60). */
  async function recordHostAct(event: EventEnvelope) {
    const data = (event.data ?? {}) as {
      call?: string;
      byAgent?: { id: string; name: string; of: string; ofName: string; delegation?: string };
      participant?: string; user?: string; name?: string;
      locked?: boolean; enabled?: boolean; state?: string;
    };
    if (!data.call || !data.byAgent) return;
    const callId = data.call;
    const current = await repository.agentAppointmentOfCall(event.workspace, callId);
    const delegationId = data.byAgent.delegation ?? current?.delegation ?? "";
    if (!delegationId) return;
    let action: HostActKind | undefined;
    let capability: string | undefined;
    let target: AgentActRecord["target"];
    if (event.type === "rtc.call.changed" && data.locked !== undefined) {
      action = data.locked ? "lock" : "unlock";
      capability = "rtc.call.update";
    } else if (event.type === "rtc.participant.admitted" && data.user) {
      action = "admit";
      capability = "rtc.participant.admit";
      target = { ...(data.participant ? { participant: data.participant } : {}), user: data.user, ...(data.name ? { name: data.name } : {}) };
    } else if (event.type === "rtc.participant.removed" && data.user) {
      action = "remove";
      capability = "rtc.participant.remove";
      target = { ...(data.participant ? { participant: data.participant } : {}), user: data.user, ...(data.name ? { name: data.name } : {}) };
    } else if (event.type === "rtc.participant.hand" && data.participant) {
      action = "lower_hand";
      capability = "rtc.hand.lower";
      target = { participant: data.participant, ...(data.user ? { user: data.user } : {}), ...(data.name ? { name: data.name } : {}) };
    } else if (event.type === "rtc.call.ended") {
      action = "end";
      capability = "rtc.call.end";
    } else if (event.type === "rtc.call.attendance") {
      action = "attendance";
      capability = "meet.attendance.set";
    } else if (event.type === "recording.call.changed" && (data.state === "requested" || data.state === "finalizing")) {
      action = data.state === "requested" ? "recording_start" : "recording_stop";
      capability = data.state === "requested" ? "recording.recording.start" : "recording.recording.stop";
    }
    if (!action || !capability) return;
    const record: AgentActRecord = {
      id: `act-${event.id}`,
      workspace: event.workspace,
      call: callId,
      delegation: delegationId,
      action,
      capability,
      agent: { id: data.byAgent.id, name: data.byAgent.name, of: data.byAgent.of, ofName: data.byAgent.ofName },
      ...(target ? { target } : {}),
      at: now(),
    };
    await repository.putAgentAct(record);
    await publish(system(event.workspace), "meet.agent.acted", callId, {
      id: record.id, delegation: delegationId, action, capability, agent: record.agent.id, agentName: record.agent.name, onBehalfOf: record.agent.of,
      ...(target?.participant ? { target: target.participant } : {}), ...(target?.user ? { targetUser: target.user } : {}),
    });
  }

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
    if (allowedByPolicy && !allowedByPolicy.allowed) return { allowed: false, reason: "organization", message: allowedByPolicy.because, ...(allowedByPolicy.rule ? { rule: allowedByPolicy.rule } : {}) };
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

  /** Clamps default starting lists to the 4-level policy ceiling so appointing succeeds even when specific acts are tightened (AGH-030). */
  async function clampedStartingLists(workspace: string, person: string): Promise<DelegationLists> {
    const base = startingLists(currentOffer());
    const policy = options.delegationPolicy?.();
    if (!policy) return base;
    const clamped: DelegationLists = { free: [], ask: [], never: [] };
    for (const [ruling, caps] of [["free", base.free], ["ask", base.ask], ["never", base.never]] as const) {
      for (const capability of caps) {
        const held = await policy.most(workspace, person, "host", capability);
        const effective: ListedRuling = held && RULING_ORDER[held.ruling] < RULING_ORDER[ruling] ? held.ruling : ruling;
        clamped[effective].push(capability);
      }
    }
    return clamped;
  }

  /** Effective policy ceilings for every host act, for the UI and callers (AGH-030, HAT-16). */
  async function actPoliciesOf(workspace: string, person: string): Promise<CallActPolicy[]> {
    const policy = options.delegationPolicy?.();
    return Promise.all(currentOffer().map(async (act): Promise<CallActPolicy> => {
      const held = await policy?.most(workspace, person, "host", act.capability);
      const most: ListedRuling = held && RULING_ORDER[held.ruling] < RULING_ORDER[act.most] ? held.ruling : act.most;
      const entry: CallActPolicy = { capability: act.capability, most };
      if (held && (RULING_ORDER[held.ruling] < RULING_ORDER[act.most] || held.locked)) {
        entry.rule = { key: held.rule.key, level: held.rule.level };
        if (held.locked) entry.locked = { level: held.locked.level, reason: held.locked.reason };
      }
      return entry;
    }));
  }

  /** Combines organization Meet hearing settings with Copilot's 4-level hearing policy (strictest wins, AGH-030). */
  async function effectiveHearing(workspace: string, person: string) {
    const org = await options.policy(workspace);
    const four = await options.delegationPolicy?.()?.hearing?.(workspace, person);
    return {
      hosting: org.hosting,
      hearing: org.hearing !== false && four?.allowed !== false,
      hearingReason: org.hearing === false ? hearingForbidden : four?.because ?? hearingForbidden,
      withGuests: org.hearingWithGuests !== false && four?.withGuests !== false,
    };
  }

  /** Whether room hearing by an appointed agent is available for this caller's organization now (AGH-105, AGH-110). */
  async function hearingAvailability(context: ExecutionContext): Promise<Availability> {
    const effective = await effectiveHearing(context.workspace, context.actor.id);
    if (!effective.hosting) return { state: "not_enabled", reason: refusals.organization };
    if (!effective.hearing) return { state: "not_enabled", reason: effective.hearingReason };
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
   * and everyone is told once. A recurring series keeps waiting for future occurrences unless `keepSeries: false` or
   * the host lost host standing (`appointer_left`, confirmed owner default).
   */
  async function finished(delegation: AgentDelegation, by?: ExecutionContext, opts?: { keepSeries?: boolean; leaveReason?: AttendeeLeaveReason } | AttendeeLeaveReason) {
    const keepSeries = typeof opts === "object" ? opts.keepSeries : undefined;
    const leaveReason = typeof opts === "string" ? opts : opts?.leaveReason;
    if (delegation.place.type !== CALL_RESOURCE) return;
    const call = delegation.place.id;
    const beforePlace = await options.agents()?.get(delegation.workspace, call, delegation.id).catch(() => undefined);
    const row = await repository.atomically(async (store) => {
      const found = await store.agentAppointmentOfCall(delegation.workspace, call);
      if (!found || found.delegation !== delegation.id) return undefined;
      const occurrenceEnd = delegation.ended === "place_ended" || delegation.ended === "expired"
        || (keepSeries !== false && (delegation.ended === "stopped" || delegation.ended === "removed"));
      const goesOn = found.series && occurrenceEnd;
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
    if (row && delegation.ended && delegation.ended !== "place_ended" && delegation.ended !== "expired") {
      await options.onRevoked?.(delegation.workspace, row.meeting, call, row.host, delegation.ended);
    }
    if (delegation.role === "attendee") {
      const pending = pendingLeaveReason.get(delegation.id);
      const reason: AttendeeLeaveReason = leaveReason ?? pending ?? (delegation.ended === "place_ended" ? "call_ended" : "stopped");
      await finalizeAttendeeNotes(delegation.workspace, call, delegation.appointedBy, reason).catch((error) => log(error, "Finalizing private attending notes failed"));
      if (pending && (!leaveReason || leaveReason === pending)) pendingLeaveReason.delete(delegation.id);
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
    const lists = chosen.settings.lists ?? await clampedStartingLists(as.workspace, meeting.host);
    const { minutes } = await options.policy(as.workspace);
    const before = await repository.agentAppointmentOfCall(as.workspace, call.id);
    const delegation = await delegations.appoint(as, { place: { type: CALL_RESOURCE, id: call.id }, role: "host", appointedBy: meeting.host, source, ...lists,
      agent: { kind: "personal", id: account.id, name: account.name, person: meeting.host }, expiresAt: now() + minutes * 60_000 });
    const face = (await options.feed?.()?.identity?.(as.workspace, meeting.host).catch(() => undefined))?.face;
    const hostName = (await options.memberships?.people(as.workspace, [meeting.host]).catch(() => []))?.[0]?.name
      ?? (meeting.host === as.actor.id ? as.actor.name : undefined);
    try {
      // The roster reads "Mochi · Ada's agent": a client that knows no kind still sees whose agent it is (AGH-100).
      await agents.join(as, call.id, delegation, { id: account.id, name: account.label, of: meeting.host, ...(hostName ? { forName: hostName } : {}), hosting: true, role: "host", appointedBy: meeting.host, ...(face && { face }) });
    } catch (error) {
      // An appointment whose agent could not join is none: it is taken back, and nothing stays that could act.
      if (before?.delegation !== delegation.id) await delegations.end(as, delegation.id, "stopped").catch((failure) => log(failure, "Taking back an appointment whose agent could not join failed"));
      throw error;
    }
    const current = await repository.agentAppointment(as.workspace, meeting.id);
    await repository.putAgentAppointment({ workspace: as.workspace, meeting: meeting.id, host: meeting.host, state: "appointed", call: call.id, delegation: delegation.id,
      series: chosen.series, settings: chosen.settings, revision: (current?.revision ?? 0) + 1, updatedAt: now() });
    await options.onAppointed?.(as.workspace, call.id);
    if (before?.delegation !== delegation.id) {
      await publish(as, "meet.agent.appointed", call.id, { delegation: delegation.id, account: account.id, by: meeting.host, ...(delegation.expiresAt !== undefined && { expiresAt: delegation.expiresAt }) });
      // Apply attendance rule and process anyone already waiting when the agent joins (AGH-172, AGH-174).
      if (chosen.settings.attendance) await enableAttendanceIfConfigured(as.workspace, call.id, meeting.id, delegation);
      if (!delegation.never.includes("rtc.participant.admit")) {
        const acting = await agentContext(as.workspace, delegation);
        const waiting = (await calls.participants?.(acting, call.id).catch(() => []))?.filter((p) => p.admission === "waiting") ?? [];
        for (const each of waiting) await handleWaiting(as.workspace, call.id, each.id);
      }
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
    let alreadyDelivered = false;
    const finalized = await repository.atomically(async (store) => {
      const current = await store.attendeeNotes(workspace, callId, person);
      if (!current) return undefined;
      const upgradeReason = current.leftReason === "stopped" && reason !== "stopped";
      if (current.deliveredAt !== undefined && !upgradeReason) return undefined;
      alreadyDelivered = current.deliveredAt !== undefined;
      const at = now();
      const next: AttendeeNotesRecord = {
        ...current,
        leftReason: upgradeReason ? reason : (current.leftReason ?? reason),
        updatedAt: at,
        deliveredAt: current.deliveredAt ?? at,
      };
      next.summary = buildAttendeeSummary(next);
      await store.putAttendeeNotes(next);
      return next;
    });
    if (!finalized) return undefined;
    if (alreadyDelivered) return finalized;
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
    // Flow attending-agent recap back into any active Decision Goal bound to this meeting (ADR 0117).
    const decisionIdentity = options.decisionIdentity?.();
    if (decisionIdentity && (finalized.meeting || callId)) {
      const resource = finalized.meeting
        ? { workspace, type: MEETING_CALLS, id: finalized.meeting }
        : { workspace, type: CALL_RESOURCE, id: callId };
      const boundGoals = await decisionIdentity.goalsForResource(personContext, resource).catch(() => []);
      const meeting = finalized.meeting ? await repository.meeting(workspace, finalized.meeting).catch(() => undefined) : undefined;
      const href = meeting?.code
        ? `#/meet/m/${encodeURIComponent(meeting.code)}`
        : `#/meet/call/${encodeURIComponent(callId)}`;
      for (const g of boundGoals) {
        await decisionIdentity.recordAdvisorFinding(personContext, {
          goalId: g.id,
          kind: "attending_agent_recap",
          severity: "info",
          title: finalized.meetingTitle
            ? `${finalized.agentName} recap: ${finalized.meetingTitle}`
            : `${finalized.agentName} meeting recap`,
          summary: finalized.summary,
          anchors: [{ resource, anchor: { kind: "source", href } }],
          sourcePath: "attending_agent",
        }).catch(() => undefined);
      }
    }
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

  /**
   * Evaluates the strict dual gate for sending a personal Workspace Agent from meeting reminders
   * or incoming-call ringing (ADR 0117): BOTH admin feature enabled AND an AI model configured.
   */
  async function attendingAvailability(
    context: ExecutionContext,
    meetingId?: string,
  ): Promise<{ available: boolean; adminEnabled: boolean; modelConfigured: boolean; agentName?: string; reason?: string }> {
    const policy = await options.policy(context.workspace);
    const adminEnabled = Boolean(policy.hosting && policy.attending !== false);
    const modelConfigured = await isModelConfigured(options.models?.(), context.workspace);
    if (context.role === "guest") {
      return { available: false, adminEnabled, modelConfigured, reason: "Guests cannot send an attending agent." };
    }
    if (!adminEnabled) {
      return { available: false, adminEnabled, modelConfigured, reason: attendingForbiddenOrg };
    }
    if (!modelConfigured) {
      return { available: false, adminEnabled, modelConfigured, reason: NO_MODEL_CONFIGURED_REASON };
    }
    if (meetingId) {
      const meeting = await repository.meeting(context.workspace, meetingId);
      if (meeting && meeting.allowAttendingAgents === false) {
        return { available: false, adminEnabled, modelConfigured, reason: attendingForbiddenHost };
      }
    }
    const allowedByPolicy = await options.delegations()?.mayAppoint?.(context, "attendee").catch(() => undefined);
    if (allowedByPolicy && !allowedByPolicy.allowed) {
      return { available: false, adminEnabled, modelConfigured, reason: allowedByPolicy.because };
    }
    const account = await ownAgent(context.workspace, context.actor.id);
    if (typeof account === "string") {
      return { available: false, adminEnabled, modelConfigured, reason: refusals[account] };
    }
    return { available: true, adminEnabled, modelConfigured, agentName: account.name };
  }

  /**
   * Answers a ringing incoming call by sending the caller's personal Workspace Agent without
   * interrupting any other active call the caller is already in (ADR 0097, ADR 0117).
   */
  async function answerCallWithAgent(
    context: ExecutionContext,
    input: { call: string; update?: string },
  ): Promise<{ call: string; delegation: AgentDelegation; agentName: string; dismissedRing: boolean }> {
    inPerson(context);
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot send an attending agent to answer a call.");
    }
    const policy = await options.policy(context.workspace);
    if (!policy.hosting) throw refused("organization");
    if (policy.attending === false) throw new WorkspaceError("forbidden", attendingForbiddenOrg);
    const modelConfigured = await isModelConfigured(options.models?.(), context.workspace);
    if (!modelConfigured) {
      throw new WorkspaceError("not_configured", NO_MODEL_CONFIGURED_REASON);
    }

    const liveCall = await calls.get(context, input.call);
    if (!liveCall || callOver(liveCall.state)) {
      throw new WorkspaceError("conflict", "This call is no longer ringing or active.");
    }
    const ringing = await calls.ringing(context).catch(() => []);
    const isRingingForMe = ringing.some((inv) => inv.call === liveCall.id);
    const origin = await calls.originOf?.(context.workspace, liveCall.id).catch(() => undefined);
    const meeting = origin?.type === MEETING_CALLS ? await repository.meeting(context.workspace, origin.id) : undefined;
    if (meeting && meeting.allowAttendingAgents === false) {
      throw new WorkspaceError("forbidden", attendingForbiddenHost);
    }
    const person = context.actor.id;
    const isInvitedToMeeting = meeting
      ? (meeting.host === person || meeting.cohosts.includes(person) || meeting.invitees.includes(person))
      : false;
    if (!isRingingForMe && !isInvitedToMeeting) {
      throw new WorkspaceError("forbidden", "You do not have an active incoming invitation for this call.");
    }

    const agents = needs(options.agents());
    const delegations = needs(options.delegations());
    const allowedByPolicy = await delegations.mayAppoint?.(context, "attendee");
    if (allowedByPolicy && !allowedByPolicy.allowed) throw refused("organization", allowedByPolicy.because);
    const ready = await agents.ready(context.workspace);
    if (!ready.ready) throw refused("no_media", ready.reason);
    const account = await ownAgent(context.workspace, person);
    if (typeof account === "string") throw refused(account);

    const update = sanitizeUpdate(input.update);
    const resolvedPerson = (await options.memberships?.people(context.workspace, [person]).catch(() => []))?.[0]?.name ?? context.actor.name;
    const inForceCall = await delegations.inForce(context.workspace, { type: CALL_RESOURCE, id: liveCall.id });
    if (inForceCall.some((each) => each.agent.id === account.id && each.role !== "attendee")) {
      throw new WorkspaceError("conflict", "Your agent is already hosting this call.");
    }
    const attendeeActs = options.hostActs?.()?.of("attendee");
    const lists = startingLists(attendeeActs?.length ? attendeeActs : CALL_ROLE_ACTS.attendee);
    const delegation = await delegations.appoint(context, {
      place: { type: CALL_RESOURCE, id: liveCall.id },
      role: "attendee",
      appointedBy: person,
      source: "consent",
      ...lists,
      agent: { kind: "personal", id: account.id, name: account.name, person },
      expiresAt: now() + policy.minutes * 60_000,
    });
    const face = (await options.feed?.()?.identity?.(context.workspace, person).catch(() => undefined))?.face;
    try {
      const joinedParticipant = await agents.join(context, liveCall.id, delegation, {
        id: account.id,
        name: account.label,
        of: person,
        forName: resolvedPerson,
        hosting: false,
        role: "attending",
        appointedBy: person,
        ...(face && { face }),
      });
      if (policy.hearing !== false) {
        await agents.listening(context, liveCall.id, delegation.id, true, false, {
          allowGuests: policy.hearingWithGuests !== false,
        }).catch(() => undefined);
        await publish(context, "meet.listening.changed", liveCall.id, {
          on: true,
          participant: joinedParticipant.id,
          by: person,
          notes: false,
        })?.catch(() => undefined);
      }
    } catch (error) {
      await delegations.end(context, delegation.id, "stopped").catch(() => undefined);
      throw error;
    }

    // Create private attending notes record so post-call notes & goal recaps flow identically to scheduled meetings.
    const at = now();
    const notesRecord: AttendeeNotesRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      call: liveCall.id,
      ...(meeting ? { meeting: meeting.id } : {}),
      ...(meeting?.title ? { meetingTitle: meeting.title } : {}),
      person,
      agentId: account.id,
      agentName: account.name,
      ...(update ? { preparedUpdate: update } : {}),
      spokeUpdate: false,
      items: [],
      summary: buildAttendeeSummary({
        agentName: account.name,
        ...(meeting?.title ? { meetingTitle: meeting.title } : {}),
        spokeUpdate: false,
        items: [],
      }),
      createdAt: at,
      updatedAt: at,
    };
    await repository.putAttendeeNotes(notesRecord);

    // Dismiss the personal incoming ring across endpoints WITHOUT disrupting any other active call!
    let dismissedRing = false;
    if (isRingingForMe) {
      await calls.answer(context, liveCall.id, false).then(() => { dismissedRing = true; }).catch(() => undefined);
    }
    await publish(context, "meet.agent.appointed", liveCall.id, {
      delegation: delegation.id,
      account: account.id,
      by: person,
      ...(delegation.expiresAt !== undefined && { expiresAt: delegation.expiresAt }),
    });
    return { call: liveCall.id, delegation, agentName: account.name, dismissedRing };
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
      const problems = delegationListProblems(input.lists, currentOffer());
      if (problems.length) throw new WorkspaceError("invalid_input", `The lists cannot be taken: ${problems.join("; ")}.`);
    }
    const existing = await repository.agentAppointment(context.workspace, meeting.id);
    const chosenSkill = await validateSkill(context.workspace, input.skill);
    const chosenInstructions = input.instructions !== undefined ? input.instructions.trim() : undefined;
    const settings: AgentAppointmentRecord["settings"] = {
      ...existing?.settings, ...(input.lists && { lists: input.lists }), ...(input.hear !== undefined && { hear: input.hear }), ...(input.notes !== undefined && { notes: input.notes }),
      ...(input.admitRule !== undefined && { admitRule: input.admitRule }), ...(input.attendance !== undefined && { attendance: input.attendance }),
      ...(input.reviewBeforePost !== undefined && { reviewBeforePost: input.reviewBeforePost }), ...(input.minutesShare !== undefined && { minutesShare: input.minutesShare }),
      ...(chosenSkill !== undefined ? { skill: chosenSkill || undefined } : {}),
      ...(chosenInstructions !== undefined ? { instructions: chosenInstructions || undefined } : {}),
    };
    if (!settings.skill) delete settings.skill;
    if (!settings.instructions) delete settings.instructions;
    if (input.reviewBeforePost !== undefined || input.minutesShare !== undefined) {
      const nextPostMinutes = {
        ...meeting.postMinutes,
        ...(input.reviewBeforePost !== undefined ? { reviewBeforePost: input.reviewBeforePost } : {}),
        ...(input.minutesShare !== undefined ? { share: input.minutesShare } : {}),
      };
      await repository.putMeeting({ ...meeting, postMinutes: nextPostMinutes, revision: meeting.revision + 1 });
    }
    const series = input.series ?? existing?.series ?? false;
    if (series && !meeting.recurrence) throw new WorkspaceError("invalid_input", "Only a meeting that repeats is appointed for as a series.");
    if (call && !callOver(call.state)) {
      const before = await repository.agentAppointmentOfCall(context.workspace, call.id);
      const delegation = await appointTo(context, meeting, call, { series, settings }, "consent");
      if (input.hear) {
        try {
          const hearing = await effectiveHearing(context.workspace, meeting.host);
          const agents = needs(options.agents());
          const there = await agents.get(context.workspace, call.id, delegation.id);
          await agents.listening(context, call.id, delegation.id, true, Boolean(settings.notes), { allowGuests: hearing.withGuests });
          if (there) await publish(context, "meet.listening.changed", call.id, { on: true, participant: there.participant.id, by: context.actor.id, notes: Boolean(settings.notes) });
        } catch (error) {
          if (before?.delegation !== delegation.id) {
            const ended = await options.delegations()?.end(context, delegation.id, "stopped").catch(() => undefined);
            if (ended) await finished(ended, context).catch((failure) => log(failure, "Rolling back an appointment whose hearing failed"));
          }
          throw error;
        }
      }
      const saved = await repository.agentAppointment(context.workspace, meeting.id);
      return { delegation, settings: settingsOf(saved), skill: await resolvedSkillRef(context.workspace, saved?.settings.skill), waiting: false };
    }
    if (input.call) throw new WorkspaceError("conflict", "This call has ended.");
    // Before the call: checked now as far as it can be, so that the host learns here what would stop the agent then.
    const allowed = await mayAppoint(context, meeting, undefined);
    if (!allowed.allowed) throw refused(allowed.reason!, allowed.message);
    await repository.putAgentAppointment({ workspace: context.workspace, meeting: meeting.id, host: meeting.host, state: "waiting", series, settings, revision: (existing?.revision ?? 0) + 1, updatedAt: now() });
    const saved = await repository.agentAppointment(context.workspace, meeting.id);
    return { settings: settingsOf(saved), skill: await resolvedSkillRef(context.workspace, saved?.settings.skill), waiting: true };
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
    const isHost = meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id);
    const activeSkill = current || row?.state === "waiting" ? await resolvedSkillRef(context.workspace, row?.settings.skill) : undefined;
    const availableSkills = isHost && options.skills?.()?.roleOptions
      ? await options.skills()!.roleOptions!(context.workspace, "host").catch(() => undefined)
      : undefined;
    // Pending confirmation requests for this call's appointment, visible to the appointer (AGH-171).
    let pending: CallPendingConfirmation[] | undefined;
    if (current && current.delegation.appointedBy === context.actor.id) {
      const requests = options.requests?.();
      const bound = await options.delegations()?.boundRequests?.(context.workspace, current.delegation.id) ?? [];
      if (requests && bound.length) {
        const items: CallPendingConfirmation[] = [];
        for (const reqId of bound) {
          const req = await requests.get(context, reqId).catch(() => undefined);
          if (req && req.state === "waiting" && req.capability) {
            items.push({
              id: req.id, capability: req.capability, title: req.description ?? req.capability, message: req.message ?? req.description ?? req.capability,
              ...(req.input ? { input: req.input } : {}), createdAt: req.createdAt, ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
            });
          }
        }
        if (items.length) pending = items;
      }
    }
    // Agent-attributed host acts in this call: private mute notices go only to their recipient and hosts (AGH-173, AGH-176).
    let activity: CallHostActNotice[] | undefined;
    if (call && repository.agentActs) {
      const rows = await repository.agentActs(context.workspace, call.id, 100);
      const visible = rows
        .filter((entry) => !entry.private || isHost || entry.recipient === context.actor.id)
        .map(({ workspace: _ws, ...notice }) => notice);
      if (visible.length) activity = visible;
    }
    // Effective organization/group policy ceilings and locks for each hosting act (AGH-030, HAT-16).
    const actPolicies = await actPoliciesOf(context.workspace, current?.delegation.appointedBy ?? meeting.host);
    return {
      ...(current && { delegation: current.delegation }), ...(there && { participant: there.participant, state: there.state }), listening: call?.listening ?? [],
      ...(agentsList ? { agents: agentsList } : {}), ...(activeFloor ? { floor: activeFloor } : {}),
      // What the host chose is the host's and the co-hosts' to read; everyone reads who hosts, its skill and how it stands.
      ...(row && isHost && { settings: settingsOf(row) }),
      ...(activeSkill && { skill: activeSkill }),
      ...(availableSkills && { availableSkills }),
      waiting: row?.state === "waiting", appoint, actPolicies,
      ...(pending ? { pending } : {}), ...(activity ? { activity } : {}),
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
      const problems = delegationListProblems(input.lists, currentOffer());
      if (problems.length) throw new WorkspaceError("invalid_input", `The lists cannot be taken: ${problems.join("; ")}.`);
    }
    const chosenSkill = await validateSkill(context.workspace, input.skill);
    const chosenInstructions = input.instructions !== undefined ? input.instructions.trim() : undefined;
    // The delegation's revision is the appointment's: the keeper compares it, and raises it for whatever changed.
    const lists = input.lists ?? { free: current.delegation.free, ask: current.delegation.ask, never: current.delegation.never };
    const delegation = await needs(options.delegations()).update(context, current.delegation.id, input.revision, lists);
    const settings: AgentAppointmentRecord["settings"] = {
      ...current.row.settings, lists, ...(input.notes !== undefined && { notes: input.notes }), ...(input.voice !== undefined && { voice: input.voice }),
      ...(input.language !== undefined && { language: input.language }), ...(input.quiet !== undefined && { quiet: input.quiet }),
      ...(input.admitRule !== undefined && { admitRule: input.admitRule }), ...(input.attendance !== undefined && { attendance: input.attendance }),
      ...(input.reviewBeforePost !== undefined && { reviewBeforePost: input.reviewBeforePost }), ...(input.minutesShare !== undefined && { minutesShare: input.minutesShare }),
      ...(chosenSkill !== undefined ? { skill: chosenSkill || undefined } : {}),
      ...(chosenInstructions !== undefined ? { instructions: chosenInstructions || undefined } : {}),
    };
    if (!settings.skill) delete settings.skill;
    if (!settings.instructions) delete settings.instructions;
    const row = { ...current.row, settings, revision: current.row.revision + 1, updatedAt: now() };
    await repository.putAgentAppointment(row);
    if (input.attendance === true && call && !callOver(call.state)) {
      await enableAttendanceIfConfigured(context.workspace, input.call, current.row.meeting, delegation);
    }
    if (meeting && (input.reviewBeforePost !== undefined || input.minutesShare !== undefined)) {
      const nextPostMinutes = {
        ...meeting.postMinutes,
        ...(input.reviewBeforePost !== undefined ? { reviewBeforePost: input.reviewBeforePost } : {}),
        ...(input.minutesShare !== undefined ? { share: input.minutesShare } : {}),
      };
      await repository.putMeeting({ ...meeting, postMinutes: nextPostMinutes, revision: meeting.revision + 1 });
    }
    // If the agent is already listening, changing `notes` updates the live listening notice and kept transcript immediately (AGH-114).
    if (input.notes !== undefined && call && !callOver(call.state)) {
      const agents = options.agents();
      const there = await agents?.get(context.workspace, input.call, delegation.id);
      if (agents && there && call.listening?.some((entry) => entry.participant === there.participant.id)) {
        const hearing = await effectiveHearing(context.workspace, current.delegation.appointedBy);
        await agents.listening(context, input.call, delegation.id, true, input.notes, { allowGuests: hearing.withGuests });
        await publish(context, "meet.listening.changed", input.call, { on: true, participant: there.participant.id, by: context.actor.id, notes: input.notes });
      }
    }
    await publish(context, "meet.agent.updated", input.call, { delegation: delegation.id, account: delegation.agent.id, revision: delegation.revision });
    return { delegation, settings: settingsOf(row), skill: await resolvedSkillRef(context.workspace, row.settings.skill), waiting: false };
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
    const hearing = await effectiveHearing(context.workspace, meeting.host);
    if (on) await requireHearing(context);
    const notes = on && Boolean(current.row.settings.notes);
    const listening = await agents.listening(context, callId, current.delegation.id, on, notes, { allowGuests: hearing.withGuests });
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
    // Taking over immediately cancels any pending confirmation requests waiting on this appointment (AGH-175, AGH-302).
    if (held) {
      await options.delegations()?.withdrawRequests?.(context.workspace, current.delegation.id, "A host took over from the agent. What it asked about was cancelled.").catch(() => undefined);
    }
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
    // Stopping by call stops ONLY this occurrence (confirmed owner default); stopping by meeting stops the series too.
    const keepSeries = Boolean(which.call);
    // The delegation's end is what refuses the agent's next act; its leaving the call follows in this same request.
    const ended = await needs(options.delegations()).end(context, current.delegation.id, "stopped");
    await finished(ended, context, { keepSeries });
    const after = await repository.agentAppointment(context.workspace, meeting.id);
    return { delegation: ended, waiting: after?.state === "waiting" };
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
            const hearing = await effectiveHearing(workspace, meeting.host);
            if (hearing.hearing && (await hearingAvailability(sys)).state === "ready") {
              const agents = options.agents();
              const there = await agents?.get(workspace, call, delegation.id);
              if (agents && there) {
                await agents.listening(sys, call, delegation.id, true, Boolean(row.settings.notes), { allowGuests: hearing.withGuests });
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

  /** Turns hearing off for ALL listening agents (hosting and attending) when a guest joins a call whose organization or 4-level policy forbids hearing with guests present (AGH-030, AGH-110, AGH-191). */
  async function guestJoined(workspace: string, callId: string) {
    const agents = options.agents();
    const delegations = options.delegations();
    if (!agents || !delegations) return;
    const active = await delegations.inForce(workspace, { type: CALL_RESOURCE, id: callId });
    if (!active.length) return;
    const hostRow = await repository.agentAppointmentOfCall(workspace, callId);
    const sys = system(workspace);
    for (const d of active) {
      const hearing = await effectiveHearing(workspace, d.appointedBy);
      if (hearing.withGuests) continue;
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
    const data = (event.data ?? {}) as { call?: string; origin?: string; originId?: string; meeting?: string; role?: string; user?: string; participant?: string; byAgent?: unknown; id?: string; kind?: string; asker?: string; resource?: { type?: string; id?: string } };
    const tasks: Promise<unknown>[] = [];
    if (data.byAgent && data.call) tasks.push(recordHostAct(event));
    if (event.type === "rtc.call.created" && data.origin === MEETING_CALLS && data.call && data.originId) tasks.push(started(event.workspace, data.call, data.originId));
    else if (event.type === "rtc.call.ended" && data.call) tasks.push(ends(event.workspace, data.call, "place_ended"));
    else if (event.type === "rtc.participant.waiting" && data.call && data.participant) tasks.push(handleWaiting(event.workspace, data.call, data.participant));
    else if (event.type === "rtc.participant.admitted" && data.call) {
      if (data.role === "guest") tasks.push(guestJoined(event.workspace, data.call));
      if (data.user) tasks.push(personJoined(event.workspace, data.call, data.user));
    } else if (event.type === "meet.meeting.changed" && data.meeting) tasks.push(hostChanged(event.workspace, data.meeting));
    else if (event.type === "workspace.request.approved" && data.kind === "confirmation" && data.id && data.asker) tasks.push(executeApprovedRequest(event.workspace, data.id, data.asker));
    else if ((event.type === "workspace.request.declined" || event.type === "workspace.request.cancelled" || event.type === "workspace.request.lapsed") && data.kind === "confirmation" && data.resource?.type === CALL_RESOURCE && data.resource.id) {
      const callId = data.resource.id;
      tasks.push((async () => {
        const current = await inForce(event.workspace, callId);
        if (current) await restoreAgentState(event.workspace, callId, current.delegation.id);
      })());
    }
    for (const work of tasks) void work.catch((error) => log(error, `Following ${event.type} for a meeting's agent failed`));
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
    { definition: definitions.attendeeAvailability, run: (input, context) => attendingAvailability(context, (input as { meeting?: string }).meeting) },
    { definition: definitions.callAnswerAgent, run: (input, context) => answerCallWithAgent(context, input as { call: string; update?: string }) },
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
    attendingAvailability,
  };

  return {
    capabilities, observe, recordPrivateRestriction, finished, appoint, get, update, hold, stop, setFloor, listen, admitGuard,
    setAttendeeAgent, getAttendeeNotes, listAttendeeNotes, onMessagePosted, attendeeNotesPort, attendeeSyncPort,
    async activeAppointment(workspace: string, call: string) {
      const current = await inForce(workspace, call);
      if (!current) return undefined;
      const meeting = await repository.meeting(workspace, current.row.meeting);
      return { ...current, ...(meeting ? { meeting } : {}) };
    },
    /** What the delegations ask of the place's module: why a call's appointment no longer holds, who else may stop it, and whether it is held. */
    rules: {
      place: "rtc.call" as const,
      async held(delegation: AgentDelegation) {
        const there = await options.agents()?.get(delegation.workspace, delegation.place.id, delegation.id).catch(() => undefined);
        return Boolean(there?.held);
      },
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
