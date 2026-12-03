import type { AgentDelegation, DelegationEnd, DelegationLists, DelegationPlace, DelegationPlaceType, DelegationRuling } from "@open-workspace/core/agent-delegation";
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
 * - The module that owns a place registers how the place is asked again: whether it still exists and its appointer
 *   may still appoint there. A delegation whose place says no ends with that reason (AGH-004).
 * - `rule` answers only for a context that names an agent: "free" lets a call the rules would ask about run, "ask"
 *   asks its appointer, "never" refuses it. A rule that forbids was applied before it was asked, and stays (decision
 *   0042, AGH-001).
 * - An end is told to whoever listens, at once on the machine that made it and by a notice on the others, so that a
 *   stop takes effect within five seconds wherever it was made (AGH-004, AGH-302).
 * - Nothing here is provided yet: the platform's and Identity's part is package AX1.
 */

/** What the module that owns a kind of place says about its places, for the delegations bound to them. */
export interface DelegationPlaceRules {
  /** The place type it answers for, as delegations name it. */
  place: DelegationPlaceType;
  /**
   * Why a delegation no longer holds by its place, or `undefined` while it does: the place ended, or whoever
   * appointed is no longer one who may. Asked when a delegation is read for a call and by the sweep.
   */
  ended(delegation: AgentDelegation): Promise<Extract<DelegationEnd, "place_ended" | "appointer_left"> | undefined>;
  /** Whether this person may stop a delegation of the place besides its appointer and an administrator: a call's co-hosts, a space's managers. */
  mayStop(context: ExecutionContext, delegation: AgentDelegation): Promise<boolean>;
}

/** What a module asks for when it appoints: everything of a delegation the keeper does not make itself. */
export type NewDelegation = Pick<AgentDelegation, "place" | "role" | "agent" | "free" | "ask" | "never" | "source" | "expiresAt"> & { startsAt?: number };

/** How a capability names the place it acts on, so that a delegation of that place can cover its calls. */
export interface DelegatedPlaceOf {
  /** The place a call with this input acts on, or `undefined` when it names none. It may read: a session's call, a thread's conversation. */
  (input: Readonly<Record<string, unknown>>, context: ExecutionContext): Promise<DelegationPlace | undefined> | DelegationPlace | undefined;
}

export interface AgentDelegations {
  register(rules: DelegationPlaceRules): void;
  /**
   * Records an appointment by the person in `context`, whom the calling module checked may appoint at the place. The
   * agent is the appointer's own or an organization's that the place was given (AGH-002). A place has one delegation
   * in force for a role: appointing again answers it, and another agent's replaces it.
   */
  appoint(context: ExecutionContext, delegation: NewDelegation): Promise<AgentDelegation>;
  /** The delegation in force at a place for a role, or none. */
  inForce(workspace: string, place: DelegationPlace, role: AgentDelegation["role"]): Promise<AgentDelegation | undefined>;
  /** Changes the lists or the end of a delegation at the revision read, as its appointer. */
  update(context: ExecutionContext, delegation: string, revision: number, change: Partial<DelegationLists> & { expiresAt?: number }): Promise<AgentDelegation>;
  /** Ends a delegation: its appointer, an administrator, whoever its place lets stop it, or the workspace itself with a reason. Ending twice ends once. */
  end(context: ExecutionContext, delegation: string, reason: DelegationEnd): Promise<AgentDelegation>;
  /** Told of every end, whoever made it. Answers the function that stops listening. */
  onEnd(listener: (delegation: AgentDelegation) => void): () => void;
  /**
   * What the delegations say about an agent's call: `free`, `ask` or `never` with the delegation that says so, or
   * `undefined` when none covers it. Asked by the pipeline for a context whose actor names an agent or is a service
   * account, after the rules and before a request is made.
   */
  rule(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id">, input: Readonly<Record<string, unknown>>): Promise<{ ruling: Exclude<DelegationRuling, "outside">; delegation: AgentDelegation } | undefined>;
  /** The delegations in force of one agent, across places: what My agents lists (AGH-005, AGP-041). */
  of(workspace: string, agent: string): Promise<AgentDelegation[]>;
}

export const AGENT_DELEGATIONS = token<AgentDelegations>("workspace.agent-delegations", "appointments of agents to one place for a time, kept beside the grants");

/*
 * Host acts (section 6): what a hosting agent may do in a call, said by the module that offers each act. An entry
 * names a capability of the module's own; the live loop offers the registered acts of a call to the agent's run as
 * its tools, through the capability registry, so every call is checked by the pipeline. A feature of a later package,
 * polls, presenting, breakouts, registers its acts here and is imported by nobody.
 */
export interface HostAct {
  /** The capability's id. Its module registers it. */
  capability: string;
  /** The role the act belongs to: `host` in a call. */
  place: DelegationPlaceType;
  /** Whether a new appointment may do it without asking or asks first; an organization and the appointer may narrow. */
  default: keyof DelegationLists;
  /** The place a call acts on, from its input: most name the call in a property. */
  placeOf: DelegatedPlaceOf;
  /** One sentence for the agent's run on when the act is the host's to do. English; the model is told, not the page. */
  when: string;
}

export interface HostActs {
  register(act: HostAct): void;
  /** The acts registered for a place type, in the order of registration. */
  of(place: DelegationPlaceType): HostAct[];
  /** The lists a role starts with: every registered act by its default. */
  lists(place: DelegationPlaceType): DelegationLists;
}

export const HOST_ACTS = token<HostActs>("workspace.host-acts", "the acts modules offer to an agent appointed to a place");
