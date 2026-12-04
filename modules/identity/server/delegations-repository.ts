import type { AgentDelegation, DelegationEnd, DelegationPlace } from "@open-workspace/core/agent-delegation";

/*
 * Where agent delegations are kept (AX1; AGH-001 to AGH-005; docs/design/agent-host.md, section 5): beside the grants
 * of the apps, since an appointment is a grant bound to one place. A delegation is never removed when it ends: its row
 * says when and why, the audit names its id, and the bindings of its runs and requests stay, so that an approved act
 * run again after the end is known as that appointment's and refused.
 *
 * The store holds the rule the keeper relies on when two appoint at once: a place has one delegation in force per role
 * and agent, and one agent in a role that one agent holds alone, hosting a call or managing a space (AGH-025).
 */

export interface DelegationRepository {
  /**
   * Keeps a new delegation. Answers false, and keeps nothing, when the place has one that has not ended for the same
   * role and agent, or, for hosting and managing, for the role at all.
   */
  add(delegation: AgentDelegation, createdAt: number): Promise<boolean>;
  /** The delegation with this id, whichever organization it belongs to: the caller compares `workspace`. */
  get(id: string): Promise<AgentDelegation | undefined>;
  /** The delegations of a place that have not ended, the oldest first. Whether one is in force at a time is the reader's to compare. */
  at(workspace: string, place: DelegationPlace): Promise<AgentDelegation[]>;
  /** The delegations of an agent that have not ended, the newest first. */
  ofAgent(workspace: string, agent: string): Promise<AgentDelegation[]>;
  /** The delegations a person appointed, or of the agent that acts for them, that have not ended. */
  ofPerson(workspace: string, person: string): Promise<AgentDelegation[]>;
  /** A person's delegations as My agents lists them: those not ended, and those that ended at or after `endedSince`, the newest first. */
  listed(workspace: string, person: string, endedSince: number, limit: number): Promise<AgentDelegation[]>;
  /** Writes the lists, the end and the revision of one that has not ended and stands at `expectedRevision`. Answers whether it did. */
  change(delegation: AgentDelegation, expectedRevision: number): Promise<boolean>;
  /** Ends one that has not ended. Answers it as it is after, or `undefined` when it had ended or is not there: ending twice ends once. */
  end(id: string, end: { at: number; reason: DelegationEnd; by?: string }): Promise<AgentDelegation | undefined>;
  /** Binds a run or a request, by its key, to a delegation. A key is bound once: answers the delegation it is bound to after. */
  bind(workspace: string, key: string, delegation: string, at: number): Promise<string>;
  bound(workspace: string, key: string): Promise<string | undefined>;
  /** The ids of the requests bound to a delegation, ended or not: what is withdrawn when it ends. */
  requests(delegation: string): Promise<string[]>;
  /** Delegations of any organization that have not ended and whose time ran out at `now`, the earliest end first. */
  due(now: number, limit: number): Promise<AgentDelegation[]>;
  /** Delegations of any organization that have not ended, by id after `after`: for the sweep that asks their places. */
  standing(after: string | undefined, limit: number): Promise<AgentDelegation[]>;
  atomically<T>(change: (store: DelegationRepository) => Promise<T>): Promise<T>;
}
