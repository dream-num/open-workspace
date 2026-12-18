import { randomUUID } from "node:crypto";
import {
  sharedSpaceAppointment, agentDelegationSchema, appointmentBindingKey, delegationEnds, delegationInForce, delegationListProblems, delegationPlaces, delegationRoles, delegationSources, namesAgent, personInPerson,
  RULING_ORDER, type AgentDelegation, type DelegationEnd, type DelegationLists, type DelegationPlaceType, type DelegationRole,
} from "@open-workspace/core/agent-delegation";
import { CALL_AGENT_DEFAULTS } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import { grantEnd, type GrantDuration } from "@open-workspace/core/grant";
import { spaceAgentId } from "@open-workspace/server-core/space-agents";
import { administers } from "@open-workspace/core/organization";
import { MANAGED_DEFAULTS } from "@open-workspace/core/space-agent";
import { delegationRuling, type AgentDelegations, type Appointing, type DelegationPlaceRules, type DelegationPolicy, type HostActs, type NewDelegation } from "@open-workspace/server-core/agent-delegations";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { AppointmentRules } from "@open-workspace/server-core/capabilities";
import type { ConfigReader } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Requests } from "@open-workspace/server-core/requests";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { DelegationRepository } from "./delegations-repository.ts";

/*
 * The keeper of agent delegations (AX1; AGH-001 to AGH-005; docs/design/agent-host.md, section 5): Identity provides
 * `AGENT_DELEGATIONS`, beside the grants it keeps. A place's module, Meet for a call and Chat for a space, appoints
 * after its own check of who may; the pipeline asks `rule` before an agent's call of an act a role is offered; My
 * agents lists and revokes.
 *
 * What the keeper holds whoever calls it:
 * - An appointment is its appointer's own act: a caller that names an agent neither appoints nor changes one
 *   (AGH-013), and a personal agent is appointed only by the person it acts for (AGH-002). A guest appoints none.
 * - Every id on a delegation's lists is an act registered for its role (`HOST_ACTS`), on a list no laxer than the
 *   act's most. So nothing on a never list goes unruled for want of a registration.
 * - A call's appointment ends at the latest 24 hours after it starts; a space's lasts as long as the organization
 *   lets a grant last, and until revoked only where it allows that (AGH-003, AGP-032).
 * - A place has one delegation in force per role and agent and one hosting or managing agent (AGH-025): the store's
 *   indexes hold it when two appoint at once.
 * - A delegation ends once, by whoever may end it or by the workspace itself, and its end is told at once.
 */

export const DELEGATION_RESOURCE = "identity.delegation";

const id = { type: "string", minLength: 1 } as const;
const event = (type: string, description: string, required: string[], properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, resource: DELEGATION_RESOURCE, description, data: { type: "object", required, properties } });
const place = agentDelegationSchema.properties.place;
export const delegationEvents = {
  appointed: event("identity.delegation.appointed", "An agent was appointed to one place, a call or a Chat space, in a role and for a time. Its lists say what it does there without asking, asks about first and never does.",
    ["delegation", "place", "role", "agent", "appointedBy"], { delegation: id, place, role: { enum: [...delegationRoles] }, agent: { ...id, description: "The agent's account, or the service account of an organization's agent." },
      appointedBy: id, expiresAt: { type: "integer", description: "When it ends at the latest, in milliseconds since 1970; absent for one that lasts until revoked." } }),
  updated: event("identity.delegation.updated", "The lists or the end of an agent's appointment were changed by its appointer.", ["delegation", "revision"],
    { delegation: id, revision: { type: "integer" } }),
  ended: event("identity.delegation.ended", "An agent's appointment to a place ended: it was stopped, its time ran out, its place ended, its appointer may no longer appoint there, or the agent was paused or removed. From then on the agent does no act of its role there.",
    ["delegation", "place", "role", "agent", "reason", "revoked"], { delegation: id, place, role: { enum: [...delegationRoles] }, agent: id, reason: { enum: [...delegationEnds] },
      by: { ...id, description: "Who ended it, when a person did." }, revoked: { const: true, description: "It took an agent's authority away: the journal of revocations keeps it (decision 0045)." } }),
} as const;

/** The roles a kind of place has. */
const rolesAt: Record<DelegationPlaceType, readonly DelegationRole[]> = { "rtc.call": ["host", "attendee"], "chat.conversation": ["spaceAgent"] };
/** The roles one agent holds alone in a place: a call has one hosting agent, a space one managing agent (AGH-025). */
const heldAlone: readonly DelegationRole[] = ["host", "spaceAgent"];
/** The ends a person makes, which only someone who may stop the appointment makes. The others are the workspace's own findings. */
const personsEnds: readonly DelegationEnd[] = ["stopped", "removed"];
const HOSTING_MS = CALL_AGENT_DEFAULTS.hostingMinutes * 60_000;
/**
 * How far ahead of its appointing an appointment may start: enough for a call about to begin, so that a start far
 * ahead cannot carry its end past the day a call's appointment lasts. Reasoned, and the lead's reading (2026-12-04).
 */
export const APPOINT_AHEAD_MS = 15 * 60_000;
/** Why an appointment ended, in the words a withdrawn request carries to whoever it waited on. */
const endWords: Record<DelegationEnd, string> = {
  stopped: "it was stopped", expired: "its time ran out", place_ended: "its call or space ended", appointer_left: "whoever appointed the agent may no longer appoint there",
  agent_paused: "the agent was paused", removed: "the agent was removed from the place", replaced: "another appointment took its place",
};
const SPACE_MS = MANAGED_DEFAULTS.appointmentDays * 24 * 60 * 60_000;

export interface DelegationsOptions {
  repository: DelegationRepository;
  acts: HostActs;
  agents: Pick<AgentAccounts, "of">;
  serviceAccounts: Pick<ServiceAccounts, "of">;
  /** Absent in a workspace without accounts, where its one person is its owner. */
  memberships?: Pick<Memberships, "roles">;
  events?: Pick<Events, "publish" | "listen">;
  /** The organization's durations for grants, which a space's appointment follows (AGP-032). */
  configuration?: Pick<ConfigReader, "resolve">;
  /** Looked up at each call: the module that keeps the agents' rules starts after this one, and may be absent. */
  policy?(): DelegationPolicy | undefined;
  /** The request service, which withdraws what an ended appointment asked (the lead's reading, 2026-12-04). */
  requests?(): Pick<Requests, "withdraw"> | undefined;
  now?(): number;
}

export function agentDelegations(options: DelegationsOptions) {
  const { repository, acts, events } = options;
  const now = options.now ?? Date.now;
  const places = new Map<DelegationPlaceType, DelegationPlaceRules>();
  const listeners = new Set<(delegation: AgentDelegation) => void>();
  /** Ends this process told its listeners of already, so that the event of the same end tells them once. */
  const told = new Set<string>();

  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  const unknown = () => new WorkspaceError("not_found", "There is no such appointment in this organization.");
  const inPerson = (what: string) => new WorkspaceError("forbidden", `A person ${what} in person, signed in to the workspace: not through an app acting for them.`, { detail: { resolution: "sign_in" }, retryable: false });

  /**
   * Withdraws every request the appointment made that still waits, with the reason: nobody is left asked about an act
   * that can no longer happen (the lead's reading of 2026-12-04). Its approval would let nothing through anyway, since
   * the pipeline reads the appointment again. Asked once where the end was made and again by the worker's delivery of
   * its event, so a failure here is made good there. Answers how many it withdrew.
   */
  async function withdrawFor(delegation: AgentDelegation): Promise<number> {
    const requests = options.requests?.();
    if (!requests || delegation.endedAt === undefined) return 0;
    const reason = `The agent's appointment here ended: ${endWords[delegation.ended ?? "stopped"]}. What it asked about can no longer happen.`;
    let withdrawn = 0;
    for (const id of await repository.requests(delegation.id)) if (await requests.withdraw(delegation.workspace, id, reason)) withdrawn++;
    return withdrawn;
  }

  /** Tells this process's listeners of an end once, and withdraws what it asked. Awaited, so that an end is told before its call answers. */
  async function tell(delegation: AgentDelegation) {
    // Best effort here: the worker's delivery of the end's event withdraws again what this missed.
    await withdrawFor(delegation).catch(() => undefined);
    if (told.has(delegation.id)) return;
    told.add(delegation.id);
    // Kept small: an end is told within moments, on this machine at once and on the others by its event.
    if (told.size > 2_000) told.delete(told.values().next().value!);
    for (const listener of listeners) {
      try { listener(delegation); } catch { /* One listener's failure keeps no other from hearing of the end. */ }
    }
  }

  /** Ends one delegation in its transaction, with its event. Answers it as it is after, or `undefined` when it had ended. */
  async function endIn(store: DelegationRepository, context: ExecutionContext, delegation: AgentDelegation, reason: DelegationEnd, by?: string) {
    const after = await store.end(delegation.id, { at: now(), reason, ...(by && { by }) });
    if (after) {
      await events?.publish({ ...context, workspace: after.workspace }, delegationEvents.ended.type,
        { delegation: after.id, place: after.place, role: after.role, agent: after.agent.id, reason, ...(by && { by }), revoked: true }, { subject: after.id });
    }
    return after;
  }

  /** Ends each of these that has not ended, as the workspace, and tells of each. */
  async function endAll(delegations: AgentDelegation[], reason: DelegationEnd) {
    let ended = 0;
    for (const delegation of delegations) {
      const after = await repository.atomically((store) => endIn(store, system(delegation.workspace), delegation, reason));
      if (after) { await tell(after); ended++; }
    }
    return ended;
  }

  /** Until when a new or changed appointment lasts, held to what its place and the organization allow. `null` asks for until revoked. */
  /**
   * Until when an appointment lasts, from `from`, the time it is appointed or changed (AGH-003): a call's at the latest a
   * day after; a space's, when no end is asked, the default 90 days, and `null` asks for until revoked, which only an
   * organization that allows grants until revoked gives. Every end is held within the organization's longest grant,
   * and cut rather than refused: the answer gives the end it got (the lead's reading, 2026-12-04).
   */
  async function endOf(workspace: string, type: DelegationPlaceType, startsAt: number, from: number, asked: number | null | undefined): Promise<number | undefined> {
    if (asked !== undefined && asked !== null && (!Number.isInteger(asked) || asked < 0)) throw new WorkspaceError("invalid_input", "An appointment's end is a whole number of milliseconds since 1970.");
    if (asked !== undefined && asked !== null && asked <= startsAt) throw new WorkspaceError("invalid_input", "An appointment ends after it starts.");
    if (type === "rtc.call") return Math.min(asked ?? Infinity, from + HOSTING_MS);
    const read = async (key: string) => (await options.configuration?.resolve(key, { organization: workspace }))?.value;
    const longest = grantEnd(((await read("identity.grantMaximum")) ?? "P90D") as GrantDuration, () => from) ?? from + SPACE_MS;
    if (asked === null && await read("identity.grantUntilRevoked") === true) return undefined;
    return Math.min(asked ?? from + SPACE_MS, longest);
  }

  function listsOf(role: DelegationRole, lists: DelegationLists) {
    const problems = delegationListProblems(lists, acts.of(role));
    if (problems.length) throw new WorkspaceError("invalid_input", `The appointment's lists do not fit what the role ${role} is offered: ${problems.join("; ")}.`, { retryable: false });
    return { free: [...lists.free], ask: [...lists.ask], never: [...lists.never] };
  }

  /** Refuses placing any act on a list laxer than the 4-level policy allows (AGH-030, HAT-16). */
  async function checkPolicyLists(workspace: string, person: string, role: DelegationRole, lists: DelegationLists) {
    const policy = options.policy?.();
    if (!policy) return;
    for (const [ruling, capabilities] of [["free", lists.free], ["ask", lists.ask]] as const) {
      for (const capability of capabilities) {
        const held = await policy.most(workspace, person, role, capability);
        if (held && RULING_ORDER[ruling] > RULING_ORDER[held.ruling]) {
          throw new WorkspaceError("forbidden", `Policy rule ${held.rule.key} (set by ${held.rule.level}) allows at most ${held.ruling} for ${capability}.`, {
            detail: { resolution: "forbidden_by_policy", rule: held.rule.key, level: held.rule.level }, retryable: false,
          });
        }
      }
    }
  }

  /** Whether the agent may be appointed now, and by this person: their own, active and not paused, or an active service account of the organization. */
  async function checkAgent(workspace: string, given: NewDelegation) {
    const { agent, appointedBy } = given;
    if (agent.kind === "personal") {
      const account = await options.agents.of(workspace, agent.id);
      // Nobody appoints another person's agent (AGH-002): a personal agent is appointed by the person it acts for.
      if (!account || account.person !== appointedBy || agent.person !== appointedBy) throw new WorkspaceError("forbidden", "A person appoints their own Workspace Agent, and nobody else's.", { retryable: false });
      if (!account.active) throw new WorkspaceError("forbidden", "This agent's person is not an active member of the organization, so it is appointed nowhere.", { retryable: false });
      if (account.pausedAt !== undefined) throw new WorkspaceError("conflict", "This agent is paused. Resume it in My agents before appointing it.", { hint: "Resume the agent with identity.agent.resume.", hintCapabilities: ["identity.agent.resume"], retryable: false });
      return;
    }
    if (agent.kind === "space") {
      if (given.place.type !== "chat.conversation" || given.role !== "spaceAgent" || agent.person !== undefined || agent.id !== spaceAgentId(workspace, given.place.id)) {
        throw new WorkspaceError("forbidden", "A space agent belongs to exactly one space.");
      }
      return;
    }
    const account = await options.serviceAccounts.of(agent.id);
    if (!account || account.workspace !== workspace || !account.active || agent.person !== undefined) {
      throw new WorkspaceError("forbidden", "Only an active agent of this organization is appointed here.", { retryable: false });
    }
  }

  /** Why this person may not have an agent appointed in the role now, by who they are and the organization's rules; `undefined` where they may. */
  async function appointerProblem(workspace: string, appointer: string, role: DelegationRole): Promise<Exclude<Appointing, { allowed: true }> | undefined> {
    if (options.memberships?.roles) {
      const membership = (await options.memberships.roles(workspace, [appointer])).get(appointer);
      if (!membership) return { allowed: false, because: "Only an active member of the organization appoints an agent." };
      if (membership === "guest") return { allowed: false, because: "A guest appoints no agent." };
    }
    // The organization's rule for the role, at the appointer's levels (AGH-030, HAT-04).
    const forbidden = await options.policy?.()?.appointing?.(workspace, appointer, role);
    return forbidden && { allowed: false, because: forbidden.because, rule: forbidden.rule };
  }
  async function checkAppointer(workspace: string, appointer: string, role: DelegationRole) {
    const problem = await appointerProblem(workspace, appointer, role);
    if (!problem) return;
    throw new WorkspaceError("forbidden", problem.because, { retryable: false,
      ...(problem.rule && { detail: { resolution: "forbidden_by_policy", rule: problem.rule.key, level: problem.rule.level } }) });
  }

  const port: AgentDelegations = {
    register(rules) {
      if (places.has(rules.place)) throw new Error(`Two modules answer for the places of the type ${rules.place}.`);
      places.set(rules.place, rules);
    },

    async appoint(context, given) {
      if (!delegationPlaces.includes(given.place.type) || !given.place.id) throw new WorkspaceError("invalid_input", "An agent is appointed to a call or to a Chat space.");
      if (!rolesAt[given.place.type].includes(given.role)) throw new WorkspaceError("invalid_input", `The role ${given.role} is not one of a ${given.place.type}.`);
      if (!delegationSources.includes(given.source)) throw new WorkspaceError("invalid_input", "An appointment comes from consent, an administrator or a rule.");
      // Who may appoint by each source: the appointer themselves; an administrator, in someone's name; a rule, as the
      // workspace itself. Never an agent, whatever source it names (AGH-002, AGH-013).
      if (given.source === "policy" ? context.actor.kind !== "system" : namesAgent(context) || context.actor.kind !== "person") {
        throw new WorkspaceError("forbidden", given.source === "policy" ? "Only the workspace itself makes an appointment by a rule." : "An agent appoints no agent: only a person does, themselves.", { retryable: false });
      }
      // Nor an app acting for the person: appointing hands the agent the place, so the person does it in person (CA1's review).
      if (given.source !== "policy" && !personInPerson(context)) throw inPerson("appoints an agent");
      if (given.source === "consent" && given.appointedBy !== context.actor.id) throw new WorkspaceError("forbidden", "An appointment by consent is made by its appointer themselves.", { retryable: false });
      if (given.source === "administrator" && !administers(context.role) && !context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only an administrator of the organization appoints in someone else's name.", { detail: { resolution: "ask_admin" }, retryable: false });
      }
      const lists = listsOf(given.role, given);
      await checkAppointer(context.workspace, given.appointedBy, given.role);
      await checkPolicyLists(context.workspace, given.appointedBy, given.role, lists);
      await checkAgent(context.workspace, given);
      const at = now();
      if (given.startsAt !== undefined && (!Number.isInteger(given.startsAt) || given.startsAt < 0)) throw new WorkspaceError("invalid_input", "An appointment's start is a whole number of milliseconds since 1970.");
      const startsAt = given.startsAt ?? at;
      if (startsAt > at + APPOINT_AHEAD_MS) throw new WorkspaceError("invalid_input", `An appointment starts at most ${APPOINT_AHEAD_MS / 60_000} minutes after it is made. Appoint the agent when its place is about to begin.`, { retryable: false });
      const expiresAt = await endOf(context.workspace, given.place.type, startsAt, at, given.expiresAt);
      const made: AgentDelegation = {
        id: `dlg-${randomUUID()}`, workspace: context.workspace, place: { type: given.place.type, id: given.place.id }, role: given.role,
        agent: { kind: given.agent.kind, id: given.agent.id, name: given.agent.name, ...(given.agent.person && { person: given.agent.person }) }, appointedBy: given.appointedBy,
        ...lists, source: given.source, startsAt, ...(expiresAt !== undefined && { expiresAt }), revision: 1,
      };
      const ended: AgentDelegation[] = [];
      const result = await repository.atomically(async (store) => {
        const standing: AgentDelegation[] = [];
        // What ran out of time and was not swept yet holds its place no longer.
        for (const each of await store.at(context.workspace, made.place)) {
          if (each.expiresAt !== undefined && each.expiresAt <= at) { const after = await endIn(store, system(each.workspace), each, "expired"); if (after) ended.push(after); }
          else standing.push(each);
        }
        const same = standing.find((each) => each.role === made.role && each.agent.id === made.agent.id);
        // Appointing again by the same appointer answers the one in force.
        if (same && same.appointedBy === made.appointedBy) return same;
        const holder = same ?? (heldAlone.includes(made.role) ? standing.find((each) => each.role === made.role) : undefined);
        if (holder) {
          // While another person's agent holds the role, appointing is refused (AGH-025, HAT-15).
          if (holder.appointedBy !== made.appointedBy) {
            throw new WorkspaceError("conflict", made.role === "attendee" ? "This agent attends this call already." : `${holder.agent.name} holds this role here already. Its appointment is stopped before another agent is appointed.`, { retryable: false });
          }
          // The same appointer with another agent appoints anew: the earlier appointment is replaced.
          const after = await endIn(store, context, holder, "replaced", context.actor.kind === "person" ? context.actor.id : undefined);
          if (after) ended.push(after);
        }
        if (!await store.add(made, at)) throw new WorkspaceError("conflict", "Another agent was appointed here at the same moment. Read the place's appointment and try again.", { retryable: true });
        await events?.publish(context, delegationEvents.appointed.type,
          { delegation: made.id, place: made.place, role: made.role, agent: made.agent.id, appointedBy: made.appointedBy, ...(expiresAt !== undefined && { expiresAt }) }, { subject: made.id });
        return made;
      });
      for (const each of ended) await tell(each);
      return result;
    },

    async inForce(workspace, at) {
      const time = now();
      return (await repository.at(workspace, at)).filter((each) => delegationInForce(each, time));
    },

    async update(context, delegation, revision, change) {
      if (namesAgent(context)) throw new WorkspaceError("forbidden", "An agent changes no appointment: only its appointer does, themselves.", { retryable: false });
      if (!personInPerson(context)) throw inPerson("changes an appointment");
      const current = await repository.get(delegation);
      if (!current || current.workspace !== context.workspace) throw unknown();
      const managesSpace = sharedSpaceAppointment(current) && await places.get(current.place.type)?.mayStop(context, current);
      if (sharedSpaceAppointment(current) ? !managesSpace : current.appointedBy !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the appointer or a manager of a space-owned agent changes its appointment.", { retryable: false });
      }
      const at = now();
      if (!delegationInForce(current, at) && current.startsAt <= at) throw new WorkspaceError("conflict", "This appointment has ended. Appoint the agent anew.", { retryable: false });
      const lists = listsOf(current.role, { free: change.free ?? current.free, ask: change.ask ?? current.ask, never: change.never ?? current.never });
      await checkPolicyLists(current.workspace, sharedSpaceAppointment(current) ? context.actor.id : current.appointedBy, current.role, lists);
      const expiresAt = change.expiresAt === undefined ? current.expiresAt : await endOf(current.workspace, current.place.type, current.startsAt, at, change.expiresAt);
      if (expiresAt !== undefined && expiresAt <= at) throw new WorkspaceError("invalid_input", "An appointment's end is in the future. To end it now, stop it.");
      const { expiresAt: _before, ...rest } = current;
      const next: AgentDelegation = { ...rest, ...lists, ...(expiresAt !== undefined && { expiresAt }), revision: current.revision + 1 };
      return repository.atomically(async (store) => {
        if (current.revision !== revision || !await store.change(next, revision)) {
          throw new WorkspaceError("conflict", "The appointment changed meanwhile. Read it again and change it at its revision now.", { detail: { revision: (await store.get(delegation))?.revision ?? current.revision }, retryable: true });
        }
        await events?.publish(context, delegationEvents.updated.type, { delegation, revision: next.revision }, { subject: delegation });
        return next;
      });
    },

    async end(context, delegation, reason) {
      const current = await repository.get(delegation);
      if (!current || current.workspace !== context.workspace) throw unknown();
      const workspaces = context.actor.kind === "system";
      // What a person does, stopping the agent or removing it from the place, is done by one who may; an agent stops
      // no appointment. The other ends are what the workspace or the place's module found, the place ended, the time
      // ran out, the appointer or the agent may no longer, and are said by the workspace's own context alone.
      if (!workspaces && !personsEnds.includes(reason)) throw new WorkspaceError("forbidden", `Only the workspace itself ends an appointment as ${reason}; a person who may stop it revokes it.`, { retryable: false });
      if (!workspaces) {
        if (namesAgent(context)) throw new WorkspaceError("forbidden", "An agent ends no appointment: a person who may stop it does.", { retryable: false });
        if (!personInPerson(context)) throw inPerson("revokes an appointment");
        const may = (!sharedSpaceAppointment(current) && current.appointedBy === context.actor.id) || current.agent.person === context.actor.id || administers(context.role) || context.scopes.includes("admin")
          || await places.get(current.place.type)?.mayStop(context, current).catch(() => false);
        if (!may) throw new WorkspaceError("forbidden", "Only whoever appointed the agent, the agent's person, an administrator, or someone the place lets stop it ends this appointment.", { retryable: false });
      }
      if (current.endedAt !== undefined) return current;
      const by = !workspaces && context.actor.kind === "person" && personsEnds.includes(reason) ? context.actor.id : undefined;
      const after = await repository.atomically((store) => endIn(store, context, current, reason, by));
      if (after) await tell(after);
      // Two ending at once: the other's end stands.
      return after ?? (await repository.get(delegation))!;
    },

    async bind(delegation, binding) {
      const current = await repository.get(delegation);
      if (!current || !delegationInForce(current, now())) throw new WorkspaceError("conflict", "Only an appointment in force has runs and requests bound to it.", { retryable: false });
      const bound = await repository.bind(current.workspace, appointmentBindingKey(binding), current.id, now());
      if (bound !== current.id) throw new WorkspaceError("conflict", "This run or request belongs to another appointment already.", { retryable: false });
    },

    runAppointment: (workspace, run) => repository.bound(workspace, appointmentBindingKey({ run })),

    onEnd(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    rule: (context, definition, input, resumes) => delegationRuling({
      acts,
      delegation: async (workspace, wanted) => { const found = await repository.get(wanted); return found?.workspace === workspace ? found : undefined; },
      bound: (workspace, key) => repository.bound(workspace, key),
      held: (delegation) => places.get(delegation.place.type)?.held?.(delegation) ?? Promise.resolve(false),
      policy: options.policy, now,
    }, context, definition, input, resumes),

    async of(workspace, agent) {
      const time = now();
      const active = (await repository.ofAgent(workspace, agent)).filter((each) => delegationInForce(each, time));
      const available: AgentDelegation[] = [];
      for (const each of active) {
        if (sharedSpaceAppointment(each)) {
          const rules = places.get(each.place.type);
          if (!rules?.held || await rules.held(each) || await rules.ended(each)) continue;
        }
        available.push(each);
      }
      return available;
    },

    async mayAppoint(context, role) {
      if (!delegationRoles.includes(role)) throw new WorkspaceError("invalid_input", `${role} is not a role an agent is appointed to.`);
      if (namesAgent(context) || context.actor.kind !== "person") return { allowed: false, because: "An agent appoints no agent: only a person does, themselves." };
      if (!personInPerson(context)) return { allowed: false, because: "A person appoints an agent in person, signed in to the workspace: not through an app acting for them." };
      return await appointerProblem(context.workspace, context.actor.id, role) ?? { allowed: true };
    },

    async get(workspace, id) {
      const found = await repository.get(id);
      return found?.workspace === workspace ? found : undefined;
    },

    async withdrawRequests(workspace, delegationId, reason) {
      const requests = options.requests?.();
      if (!requests) return 0;
      const found = await repository.get(delegationId);
      if (!found || found.workspace !== workspace) return 0;
      let withdrawn = 0;
      for (const id of await repository.requests(found.id)) {
        if (await requests.withdraw(workspace, id, reason)) withdrawn++;
      }
      return withdrawn;
    },

    async boundRequests(workspace, delegationId) {
      const found = await repository.get(delegationId);
      if (!found || found.workspace !== workspace) return [];
      return repository.requests(found.id);
    },
  };

  /** What the pipeline asks (`registerAgentDelegations`). */
  const rules: AppointmentRules = { offers: (capability) => acts.act(capability).length > 0, rule: port.rule, bind: port.bind };

  /**
   * Ends what its own events end (AGH-004): the delegations a member appointed, or of their agent, once they are
   * suspended or removed; an agent's once its person paused it; an organization's agent's once its service account
   * is no longer active. Answers how many it ended.
   */
  async function onEvent(happened: Pick<EventEnvelope, "type" | "workspace" | "subject" | "data">): Promise<number> {
    const data = (happened.data ?? {}) as Record<string, unknown>;
    // A member suspended, departed, removed or made a guest may appoint no longer (AGH-002, AGH-004, OFF1).
    if (happened.type === "organization.member.departed" && typeof data.userId === "string") {
      return endAll((await repository.ofPerson(happened.workspace, data.userId)).filter((entry) => !sharedSpaceAppointment(entry)), "appointer_left");
    }
    if (happened.type === "organization.member.changed" && typeof data.userId === "string" && (data.removed === true || data.state === "suspended" || data.state === "departed" || data.role === "guest")) {
      return endAll((await repository.ofPerson(happened.workspace, data.userId)).filter((entry) => !sharedSpaceAppointment(entry)), "appointer_left");
    }
    if (happened.type === "identity.agent.paused" && typeof data.agent === "string") return endAll(await repository.ofAgent(happened.workspace, data.agent), "agent_paused");
    if (happened.type.startsWith("identity.serviceaccount.") && happened.subject) {
      const account = await options.serviceAccounts.of(happened.subject);
      if (!account || !account.active || account.workspace !== happened.workspace) return endAll(await repository.ofAgent(happened.workspace, happened.subject), "agent_paused");
    }
    // An end made on another machine: this one's listeners hear of it by its event.
    if (happened.type === delegationEvents.ended.type && typeof data.delegation === "string") {
      const ended = await repository.get(data.delegation);
      if (ended?.endedAt !== undefined) await tell(ended);
    }
    return 0;
  }

  /** The worker's delivery of an end's event: withdraws what the appointment asked, as `tell` did where it ended, and is retried until it holds. */
  async function onEnded(happened: Pick<EventEnvelope, "type" | "data">): Promise<number> {
    const data = (happened.data ?? {}) as Record<string, unknown>;
    if (happened.type !== delegationEvents.ended.type || typeof data.delegation !== "string") return 0;
    const ended = await repository.get(data.delegation);
    return ended ? withdrawFor(ended) : 0;
  }

  /**
   * The net beneath the events: ends what ran out of time, and asks each standing delegation's place whether it
   * still holds. A place's module that fails to answer ends nothing. Answers how many it ended.
   */
  async function sweep(batch = 200): Promise<number> {
    let ended = await endAll(await repository.due(now(), batch), "expired");
    let after: string | undefined;
    for (;;) {
      const standing = await repository.standing(after, batch);
      for (const delegation of standing) {
        const reason = await places.get(delegation.place.type)?.ended(delegation).catch(() => undefined);
        if (reason) ended += await endAll([delegation], reason);
      }
      if (standing.length < batch) return ended;
      after = standing[standing.length - 1].id;
    }
  }

  /** The place's name as the reader may see it, where its module says. */
  const placeName = (delegation: AgentDelegation, reader: ExecutionContext) => places.get(delegation.place.type)?.name?.(delegation, reader).catch(() => undefined) ?? Promise.resolve(undefined);

  /** Whether this signed-in person may read or undo the activity of this appointment (AGH-033, HAT-19). */
  async function mayReadPlace(delegation: AgentDelegation, reader: ExecutionContext): Promise<boolean> {
    if (reader.actor.kind !== "person" || reader.actor.agent || reader.delegation) return false;
    if (delegation.workspace !== reader.workspace) return false;
    if ((!sharedSpaceAppointment(delegation) && delegation.appointedBy === reader.actor.id) || delegation.agent.person === reader.actor.id) return true;
    if (administers(reader.role) || reader.scopes.includes("admin")) return true;
    const placeRules = places.get(delegation.place.type);
    if (!placeRules) return false;
    if (placeRules.mayReadActivity) return await placeRules.mayReadActivity(reader, delegation).catch(() => false);
    return await placeRules.mayStop(reader, delegation).catch(() => false);
  }

  /** All delegations (active or recently ended) recorded for one place in this organization. */
  const atPlace = (workspace: string, place: { type: DelegationPlaceType; id: string }) => repository.at(workspace, place);

  return { port, rules, onEvent, onEnded, sweep, placeName, mayReadPlace, atPlace, events: Object.values(delegationEvents) };
}

/** Where no store keeps delegations: nobody is appointed, and an act that is a role's alone is still refused. */
export function noDelegations(acts: HostActs, now: () => number = Date.now): { port: AgentDelegations; rules: AppointmentRules } {
  const none = () => new WorkspaceError("not_configured", "This workspace keeps no appointments of agents: its store of apps and grants is not set up.");
  const rule: AgentDelegations["rule"] = (context, definition, input, resumes) => delegationRuling({ acts, delegation: async () => undefined, bound: async () => undefined, now }, context, definition, input, resumes);
  const port: AgentDelegations = {
    register() {}, appoint: async () => { throw none(); }, inForce: async () => [], update: async () => { throw none(); }, end: async () => { throw none(); },
    bind: async () => { throw none(); }, runAppointment: async () => undefined, onEnd: () => () => {}, rule, of: async () => [], get: async () => undefined,
    mayAppoint: async () => ({ allowed: false, because: "This workspace keeps no appointments of agents: its store of apps and grants is not set up." }),
  };
  return { port, rules: { offers: (capability) => acts.act(capability).length > 0, rule, bind: port.bind } };
}
