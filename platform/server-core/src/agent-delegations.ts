import type { AgentDelegation, DelegationEnd, DelegationLists, DelegationPlace, DelegationPlaceType, DelegationRuling } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Agent delegations, as the parts that keep them, read them and show them reach each other (AX1;
 * requirements-agent-host, AGH-001 to AGH-005; docs/design/agent-host.md, sections 5 and 6). The module that owns an
 * appointment keeps its delegations and registers a source: Meet for calls, Chat for conversations. The execution pipeline asks before an agent's call whose
 * rule says "ask first"; My agents lists a person's delegations and stops them. None of them imports another.
 *
 * - A source is the authority for its place type: it answers the delegation in force as it is now, at each asking.
 * - `rule` answers only for a context that names an agent: "free" lets a call the rules would ask about run, "ask"
 *   asks its appointer, "never" refuses it. A rule that forbids was applied before it was asked, and stays (decision
 *   0042, AGH-001).
 * - Nothing here is provided yet: the platform's part is package AX1.
 */

export interface DelegationSource {
  /** The place type it answers for, as its delegations name it. */
  place: DelegationPlaceType;
  /** The delegation in force for this agent at this place, or none. */
  inForce(workspace: string, place: string, agent: string): Promise<AgentDelegation | undefined>;
  /** Every delegation of an agent that is in force, for My agents. */
  of(workspace: string, agent: string): Promise<AgentDelegation[]>;
  /** Ends a delegation, as someone the place lets stop it, or as the agent's own person. Answers it ended; ending twice ends once. */
  end(context: ExecutionContext, delegation: string, reason: DelegationEnd): Promise<AgentDelegation>;
}

/** How a capability names the place it acts on, so that a delegation of that place can cover its calls. */
export interface DelegatedPlaceOf {
  /** The place a call with this input acts on, or `undefined` when it names none. It may read: a session's call, a thread's conversation. */
  (input: Readonly<Record<string, unknown>>, context: ExecutionContext): Promise<DelegationPlace | undefined> | DelegationPlace | undefined;
}

export interface AgentDelegations {
  register(source: DelegationSource): void;
  /**
   * What the delegations say about an agent's call: `free`, `ask` or `never` with the delegation that says so, or
   * `undefined` when none covers it. Asked by the pipeline for a context whose actor names an agent or is a service account,
   * after the rules and before a request is made.
   */
  rule(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id">, input: Readonly<Record<string, unknown>>): Promise<{ ruling: Exclude<DelegationRuling, "outside">; delegation: AgentDelegation } | undefined>;
  /** The delegations in force of the caller's own agent, across places. */
  mine(context: ExecutionContext): Promise<AgentDelegation[]>;
  /** Ends one of them, through its source. */
  stop(context: ExecutionContext, delegation: Pick<AgentDelegation, "id" | "place">): Promise<AgentDelegation>;
}

export const AGENT_DELEGATIONS = token<AgentDelegations>("workspace.agent-delegations", "what lets an agent act in one place for a time, by the module that owns the place");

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
