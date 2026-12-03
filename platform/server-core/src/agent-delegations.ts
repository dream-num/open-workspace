import type { AgentDelegation, DelegatedAct, DelegationEnd, DelegationLists, DelegationPlace, DelegationPlaceType, DelegationRole, ListedRuling } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Agent delegations, as the parts that make them, keep them, read them and show them reach each other (AX1;
 * requirements-agent-host, AGH-001 to AGH-005; docs/design/agent-host.md, sections 5 and 6). Identity keeps them
 * beside its grants, since an appointment is a grant bound to one place (decision 0072, item 2) and My agents lists
 * and revokes it there. Meet makes one for a call and Chat one for a space, each after its own check of who may
 * appoint; the execution pipeline asks before an agent's call. None of them imports another.
 *
 * - A delegation covers only the run its place's module started for it: that module marks the run's context with
 *   `withDelegation`, and `rule` answers a delegation's lists only for a context that carries its mark. A mail run or
 *   a chat mention of the same agent carries none.
 * - `rule` answers only for a context that names an agent. For a capability a role is offered (`HOST_ACTS`) it always
 *   answers: "free" lets a call the rules would ask about run, "ask" asks, "never" refuses, and a call no delegation
 *   covers is refused as `unappointed`, with `forbidden`, by the pipeline: an agent does no act of a role without an
 *   appointment in force for that place and run (AGH-103, HAT-28). For any other capability it answers nothing, and
 *   the agent's ordinary rules decide. A rule that forbids was applied before it was asked, and stays (decision 0042).
 * - "Ask" goes to whom the role says: a host's to its appointer, a space agent's to any one manager of the space
 *   (AGH-171, AGH-227). An approved act is checked against the delegation again when it runs.
 * - A delegation ends by events, not by waiting to be read: the keeper ends those of a member who was suspended or
 *   removed and of an agent that was paused when that is committed, and the place's module ends them when its place
 *   ends or its appointer loses the right to appoint there (AGH-004). `ended` and a sweep are the net beneath.
 * - An end is told to whoever listens, at once on the machine that made it and by a notice on the others.
 * - Nothing here is provided yet: the platform's and Identity's part is package AX1.
 */

const delegated = Symbol("the delegation a run was started under");
type Marked = ExecutionContext & { [delegated]?: string };
/** The context of the run a place's module starts for a delegation. Only that module calls it, for a delegation it just read as in force. */
export function withDelegation(context: ExecutionContext, delegation: Pick<AgentDelegation, "id">): ExecutionContext {
  return Object.assign({ ...context }, { [delegated]: delegation.id });
}
/** The delegation a context is marked with, or `undefined`: the mark is under a symbol, so no caller's input and no queue's copy carries it. */
export const delegationMark = (context: ExecutionContext): string | undefined => (context as Marked)[delegated];

/** What the module that owns a kind of place says about its places, for the delegations bound to them. */
export interface DelegationPlaceRules {
  /** The place type it answers for, as delegations name it. */
  place: DelegationPlaceType;
  /**
   * Why a delegation no longer holds by its place, or `undefined` while it does: the place ended, or whoever
   * appointed is no longer one who may. The net under the module's own events, asked by the sweep.
   */
  ended(delegation: AgentDelegation): Promise<Extract<DelegationEnd, "place_ended" | "appointer_left"> | undefined>;
  /** Whether this person may stop a delegation of the place besides its appointer and an administrator: a call's co-hosts, a space's managers. */
  mayStop(context: ExecutionContext, delegation: AgentDelegation): Promise<boolean>;
}

/**
 * What a module asks for when it appoints: everything of a delegation the keeper does not make itself. `appointedBy`
 * is always named: it is the caller, or, where a rule makes the delegation, the person in whose name it is made, as a
 * series' appointment is made when someone else starts the call.
 */
export type NewDelegation = Pick<AgentDelegation, "place" | "role" | "agent" | "appointedBy" | "free" | "ask" | "never" | "source"> & { startsAt?: number; expiresAt?: number };

/** How a capability names the place it acts on, so that a delegation of that place can cover its calls. */
export interface DelegatedPlaceOf {
  /** The place a call with this input acts on, or `undefined` when it names none. It may read: a session's call, a thread's conversation. */
  (input: Readonly<Record<string, unknown>>, context: ExecutionContext): Promise<DelegationPlace | undefined> | DelegationPlace | undefined;
}

/** What `rule` answers for one call. */
export interface DelegationAnswer {
  ruling: ListedRuling;
  /** The delegation that says so; absent for `unappointed`. */
  delegation?: AgentDelegation;
  /** `list`: the delegation's lists. `guard`: a guard that saw the input. `unappointed`: an act of a role, and no delegation covers the call. */
  because: "list" | "guard" | "unappointed";
  /** Who is asked, for `ask`: the appointer, or the managers of the place. */
  asks?: "appointer" | "managers";
}

export interface AgentDelegations {
  register(rules: DelegationPlaceRules): void;
  /**
   * Records an appointment, which the calling module checked: who may appoint at the place, and that the agent is the
   * appointer's own or an organization's that the place was given (AGH-002). Its lists were checked against the role's
   * offer. A place has one delegation in force per role and agent, and one hosting or managing agent: appointing
   * again by the same appointer answers the one in force, or replaces it where the agent differs; while another
   * person's agent holds the role it is refused as a `conflict` (AGH-025, HAT-15).
   */
  appoint(context: ExecutionContext, delegation: NewDelegation): Promise<AgentDelegation>;
  /** The delegations in force at a place, of every role: a call's hosting agent and its attending ones. */
  inForce(workspace: string, place: DelegationPlace): Promise<AgentDelegation[]>;
  /** Changes the lists or the end of a delegation at the revision read, as its appointer. */
  update(context: ExecutionContext, delegation: string, revision: number, change: Partial<DelegationLists> & { expiresAt?: number | null }): Promise<AgentDelegation>;
  /** Ends a delegation: its appointer, an administrator, whoever its place lets stop it, or the workspace itself with a reason. Ending twice ends once. */
  end(context: ExecutionContext, delegation: string, reason: DelegationEnd): Promise<AgentDelegation>;
  /** Told of every end, whoever made it. Answers the function that stops listening. */
  onEnd(listener: (delegation: AgentDelegation) => void): () => void;
  /**
   * What the delegations say about an agent's call, or `undefined` for a capability no role is offered. Asked by the
   * pipeline for a context whose actor names an agent or is a service account, after the rules and before a request
   * is made, and again when an approved act runs.
   */
  rule(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id">, input: Readonly<Record<string, unknown>>): Promise<DelegationAnswer | undefined>;
  /** The delegations in force of one agent, across places: what My agents lists (AGH-005, AGP-041). */
  of(workspace: string, agent: string): Promise<AgentDelegation[]>;
}

export const AGENT_DELEGATIONS = token<AgentDelegations>("workspace.agent-delegations", "appointments of agents to one place for a time, kept beside the grants");

/*
 * Host acts (section 6): what an appointed agent may do in a place, by role, said by the module that offers each act.
 * An entry names a capability of the module's own; the live loop offers the registered acts of the delegation's role
 * to the agent's run as its tools, through the capability registry, so every call is checked by the pipeline. A
 * feature of a later package, polls, presenting, breakouts, registers its acts here and is imported by nobody. An
 * attending agent is offered the acts of its own role, never the host's (AGH-192).
 */
export interface HostAct extends DelegatedAct {
  /** The role the act belongs to. */
  role: DelegationRole;
  /** The place a call acts on, from its input: most name the call in a property. */
  placeOf: DelegatedPlaceOf;
  /**
   * Sees the call's input and answers what the lists cannot say: whose recording, whom to admit, whose message. Its
   * answer holds within the act's `most` (`roleActRuling`). An act declared `guarded` asks until its guard is registered.
   */
  guard?(input: Readonly<Record<string, unknown>>, context: ExecutionContext, delegation: AgentDelegation): Promise<ListedRuling | undefined>;
  /** One sentence for the agent's run on when the act is the role's to do. English; the model is told, not the page. */
  when: string;
}

export interface HostActs {
  register(act: HostAct): void;
  /** The acts registered for a role, in the order of registration. */
  of(role: DelegationRole): HostAct[];
  /** The registration of a capability, by whatever role offers it, or none: what tells `rule` that a capability is a role's act. */
  act(capability: string): HostAct[];
}

export const HOST_ACTS = token<HostActs>("workspace.host-acts", "the acts modules offer to an agent appointed to a place, by role");
