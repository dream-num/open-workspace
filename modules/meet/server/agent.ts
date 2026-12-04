import { randomUUID } from "node:crypto";
import { delegationListProblems, namesAgent, personInPerson, startingLists, type AgentDelegation, type DelegationLists } from "@open-workspace/core/agent-delegation";
import { CALL_RESOURCE, callOver, hosts, type CallView, type ListeningState, type ParticipantView } from "@open-workspace/core/call";
import { CALL_AGENT_DEFAULTS, CALL_ROLE_ACTS, callAgentCapabilities, type AgentState, type AppointRefusal, type CallAgentSettings, type MayAppoint } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { AgentAccount, AgentAccounts } from "@open-workspace/server-core/agents";
import type { CallAgents } from "@open-workspace/server-core/call-agents";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { Skills } from "@open-workspace/server-core/skills";
import { BUILTIN_ROLE_SKILLS, type ActivitySkillRef, type RoleSkillSummary } from "@open-workspace/core/skills";
import { LIVE_CAPTIONS_USE } from "./captions.ts";
import type { AgentAppointmentRecord, MeetingRecord, MeetRepository } from "./repository.ts";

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
  accounts(): AgentAccounts | undefined;
  models?(): ModelService | undefined;
  feed?(): InsideAgentFeed | undefined;
  audiences?(): Audiences | undefined;
  skills?(): Pick<Skills, "forRole" | "roleOptions"> | undefined;
  memberships?: Pick<Memberships, "people">;
  events?: Pick<Events, "publish">;
  /** Whether the organization lets agents host and hear meetings, and for how long at the most. */
  policy(workspace: string): Promise<{ hosting: boolean; minutes: number; hearing?: boolean; hearingWithGuests?: boolean }>;
  log(error: unknown, message: string): void;
  now?: () => number;
}

interface Answer {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  listening?: ListeningState[];
  settings?: CallAgentSettings;
  skill?: ActivitySkillRef;
  availableSkills?: RoleSkillSummary[];
  waiting?: boolean;
  appoint?: MayAppoint;
}
type Which = { call?: string; meeting?: string };
type Appoint = Which & { series?: boolean; hear?: boolean; notes?: boolean; lists?: DelegationLists; skill?: string; instructions?: string };
type Update = { call: string; revision: number; lists?: DelegationLists; notes?: boolean; voice?: string; language?: string; quiet?: boolean; skill?: string; instructions?: string };

export function meetAgent(options: MeetAgentOptions) {
  const { repository, calls, events, log, now = Date.now } = options;
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  const publish = (context: ExecutionContext, type: string, call: string, data: Record<string, unknown>) => events?.publish(context, type, { call, ...data }, { subject: call });
  const needs = <T>(port: T | undefined): T => port ?? (() => { throw refused("not_installed"); })();
  const settingsOf = (row: AgentAppointmentRecord | undefined): CallAgentSettings | undefined => row && {
    series: row.series, ...(row.settings.notes !== undefined && { notes: row.settings.notes }), ...(row.settings.voice !== undefined && { voice: row.settings.voice }),
    ...(row.settings.language !== undefined && { language: row.settings.language }), ...(row.settings.quiet !== undefined && { quiet: row.settings.quiet }),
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

  /**
   * An appointment ended, whoever ended it: the agent leaves the call from this process, now, the meeting's row says so,
   * and everyone is told once. A series keeps waiting for its next call where the call simply ended.
   */
  async function finished(delegation: AgentDelegation, by?: ExecutionContext) {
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
    const runningCall = row ? await calls.running(delegation.workspace, { type: MEETING_CALLS, id: row.meeting }).catch(() => undefined) : undefined;
    const wasListening = Boolean(beforePlace && runningCall?.id === call && runningCall.listening?.some((entry) => entry.participant === beforePlace.participant.id));
    // Leaving twice leaves once, so the agent is made to leave whether or not this process was the first to know.
    await options.agents()?.leave(delegation.workspace, call, delegation.id);
    const actor = by ?? system(delegation.workspace);
    if (wasListening && beforePlace) {
      await publish(actor, "meet.listening.changed", call, { on: false, participant: beforePlace.participant.id, by: delegation.endedBy ?? by?.actor.id ?? delegation.appointedBy, notes: false });
    }
    if (row) {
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
      await agents.join(as, call.id, delegation, { id: account.id, name: account.label, of: meeting.host, hosting: true, ...(face && { face }) });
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

  async function appoint(context: ExecutionContext, input: Appoint): Promise<Answer> {
    inPerson(context);
    const { meeting, call } = await place(context, input);
    if (!meeting) throw refused("not_meeting");
    if (meeting.host !== context.actor.id) throw refused("not_host");
    if (!(await options.policy(context.workspace)).hosting) throw refused("organization");
    if (input.hear) await requireHearing(context);
    if (input.lists) {
      const problems = delegationListProblems(input.lists, offer);
      if (problems.length) throw new WorkspaceError("invalid_input", `The lists cannot be taken: ${problems.join("; ")}.`);
    }
    const existing = await repository.agentAppointment(context.workspace, meeting.id);
    const chosenSkill = await validateSkill(context.workspace, input.skill);
    const chosenInstructions = input.instructions !== undefined ? input.instructions.trim() : undefined;
    const settings: AgentAppointmentRecord["settings"] = {
      ...existing?.settings, ...(input.lists && { lists: input.lists }), ...(input.hear !== undefined && { hear: input.hear }), ...(input.notes !== undefined && { notes: input.notes }),
      ...(chosenSkill !== undefined ? { skill: chosenSkill || undefined } : {}),
      ...(chosenInstructions !== undefined ? { instructions: chosenInstructions || undefined } : {}),
    };
    if (!settings.skill) delete settings.skill;
    if (!settings.instructions) delete settings.instructions;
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
    if (!meeting) return { listening: call?.listening ?? [], appoint };
    const row = await repository.agentAppointment(context.workspace, meeting.id);
    const current = call && !callOver(call.state) ? await inForce(context.workspace, call.id) : undefined;
    const there = current && await options.agents()?.get(context.workspace, call!.id, current.delegation.id);
    const canSeeSettings = meeting.host === context.actor.id || meeting.cohosts.includes(context.actor.id);
    const activeSkill = current || row?.state === "waiting" ? await resolvedSkillRef(context.workspace, row?.settings.skill) : undefined;
    const availableSkills = canSeeSettings && options.skills?.()?.roleOptions
      ? await options.skills()!.roleOptions!(context.workspace, "host").catch(() => undefined)
      : undefined;
    return {
      ...(current && { delegation: current.delegation }), ...(there && { participant: there.participant, state: there.state }), listening: call?.listening ?? [],
      // What the host chose is the host's and the co-hosts' to read; everyone reads who hosts, its skill and how it stands.
      ...(row && canSeeSettings && { settings: settingsOf(row) }),
      ...(activeSkill && { skill: activeSkill }),
      ...(availableSkills && { availableSkills }),
      waiting: row?.state === "waiting", appoint,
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
    const chosenSkill = await validateSkill(context.workspace, input.skill);
    const chosenInstructions = input.instructions !== undefined ? input.instructions.trim() : undefined;
    // The delegation's revision is the appointment's: the keeper compares it, and raises it for whatever changed.
    const lists = input.lists ?? { free: current.delegation.free, ask: current.delegation.ask, never: current.delegation.never };
    const delegation = await needs(options.delegations()).update(context, current.delegation.id, input.revision, lists);
    const settings: AgentAppointmentRecord["settings"] = {
      ...current.row.settings, lists, ...(input.notes !== undefined && { notes: input.notes }), ...(input.voice !== undefined && { voice: input.voice }),
      ...(input.language !== undefined && { language: input.language }), ...(input.quiet !== undefined && { quiet: input.quiet }),
      ...(chosenSkill !== undefined ? { skill: chosenSkill || undefined } : {}),
      ...(chosenInstructions !== undefined ? { instructions: chosenInstructions || undefined } : {}),
    };
    if (!settings.skill) delete settings.skill;
    if (!settings.instructions) delete settings.instructions;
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

  async function stop(context: ExecutionContext, which: Which): Promise<Answer> {
    inPerson(context);
    const { meeting, call } = await place(context, which);
    if (!meeting) throw none();
    const administrator = context.role === "owner" || context.role === "admin";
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

  /** A meeting's call started: an appointment that waited becomes this call's, in the host's name, whoever started the call. */
  async function started(workspace: string, call: string, meetingId: string) {
    const row = await repository.agentAppointment(workspace, meetingId), meeting = await repository.meeting(workspace, meetingId);
    if (!row || row.state !== "waiting" || !meeting) return;
    // A host who is no longer the host appointed nobody for this call.
    if (meeting.host !== row.host) { await repository.removeAgentAppointment(workspace, meetingId); return; }
    if (!(await options.policy(workspace)).hosting) return;
    // The notice may come before the call's own transaction is committed: it is looked for again for a moment.
    let view = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId });
    for (let tries = 0; view?.id !== call && tries < 10; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      view = await calls.running(workspace, { type: MEETING_CALLS, id: meetingId });
    }
    if (view?.id !== call) return;
    const sys = system(workspace);
    const delegation = await appointTo(sys, meeting, view, { series: row.series, settings: row.settings }, "policy");
    if (row.settings.hear) {
      try {
        const policy = await options.policy(workspace);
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

  /** Ends the appointment of a call for a reason that is not a person's stop. */
  async function ends(workspace: string, call: string, reason: "place_ended" | "appointer_left") {
    const row = await repository.agentAppointmentOfCall(workspace, call);
    const delegations = options.delegations();
    if (!row?.delegation || !delegations) return;
    const ended = await delegations.end(system(workspace), row.delegation, reason);
    await finished(ended);
  }

  /** Turns hearing off when a guest joins a call whose organization forbids hearing with guests present (AGH-030, AGH-110). */
  async function guestJoined(workspace: string, callId: string) {
    const policy = await options.policy(workspace);
    if (policy.hearingWithGuests !== false) return;
    const current = await inForce(workspace, callId);
    if (!current) return;
    const agents = options.agents();
    const there = await agents?.get(workspace, callId, current.delegation.id);
    if (!agents || !there) return;
    const running = await calls.running(workspace, { type: MEETING_CALLS, id: current.row.meeting });
    if (running?.id !== callId || !running.listening?.some((entry) => entry.participant === there.participant.id)) return;
    await agents.listening(system(workspace), callId, current.delegation.id, false, false);
    await publish(system(workspace), "meet.listening.changed", callId, { on: false, participant: there.participant.id, by: current.delegation.appointedBy, notes: false });
  }

  /** What Meet does about what happened elsewhere. Failures are logged: an agent never holds up a call (AGH-105). */
  function observe(event: EventEnvelope) {
    const data = event.data as { call?: string; origin?: string; originId?: string; meeting?: string; role?: string };
    const work = event.type === "rtc.call.created" && data.origin === MEETING_CALLS && data.call && data.originId ? started(event.workspace, data.call, data.originId)
      : event.type === "rtc.call.ended" && data.call ? ends(event.workspace, data.call, "place_ended")
      : event.type === "rtc.participant.admitted" && data.role === "guest" && data.call ? guestJoined(event.workspace, data.call)
      : event.type === "meet.meeting.changed" && data.meeting ? hostChanged(event.workspace, data.meeting) : undefined;
    void work?.catch((error) => log(error, `Following ${event.type} for a meeting's agent failed`));
  }
  async function hostChanged(workspace: string, meetingId: string) {
    const row = await repository.agentAppointment(workspace, meetingId), meeting = await repository.meeting(workspace, meetingId);
    if (!row || !meeting || meeting.host === row.host) return;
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
    { definition: definitions.stop, run: (input, context) => stop(context, input as Which) },
    { definition: definitions.listen, availability: hearingAvailability, run: (input, context) => listen(context, (input as { call: string; on: boolean }).call, (input as { call: string; on: boolean }).on) },
  ];

  return {
    capabilities, observe, finished, appoint, get, update, hold, stop, listen,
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
        const row = await repository.agentAppointmentOfCall(delegation.workspace, delegation.place.id);
        if (!row || row.delegation !== delegation.id) return undefined;
        const meeting = await repository.meeting(delegation.workspace, row.meeting);
        if (!meeting || meeting.host !== delegation.appointedBy) return "appointer_left" as const;
        const running = await calls.running(delegation.workspace, { type: MEETING_CALLS, id: row.meeting });
        return running?.id === delegation.place.id ? undefined : "place_ended" as const;
      },
      async mayStop(context: ExecutionContext, delegation: AgentDelegation) {
        const row = await repository.agentAppointmentOfCall(delegation.workspace, delegation.place.id);
        if (!row) return false;
        return runs(context, await repository.meeting(delegation.workspace, row.meeting), delegation.place.id).catch((error) => { if (isWorkspaceError(error)) return false; throw error; });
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
