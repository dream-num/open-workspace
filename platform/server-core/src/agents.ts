import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";
import type { Person } from "./memberships.ts";

/*
 * Each person's Workspace Agent as an account (decision 0032): a principal of the kind `agent`, bound to one member
 * of one organization, made with the member's first use. It cannot sign in and holds no credential; it acts only
 * through the workspace's own runs, as "Mochi · Ada's agent", for its person and with no more than its person holds
 * at that moment. The accounts module keeps the accounts; Copilot keeps the agent's persona, face and memory; the
 * authorization service asks here whether an agent a call names is its actor's. None of them imports another.
 */

/** An agent's account. `active` is false while its person is not an active member of the organization. */
export interface AgentAccount {
  id: string;
  workspace: string;
  /** The member it acts for, and for nobody else. */
  person: string;
  /** Its own name, such as Mochi; `label` adds whose agent it is. */
  name: string;
  /** "Mochi · Ada's agent", wherever it is shown. */
  label: string;
  active: boolean;
  createdAt: number;
}

export interface AgentAccounts {
  /**
   * The person's agent in the organization, made at their first use with this name. A name never repeats a
   * member's, and the name it has is changed only by `rename`. Refused for someone who is not an active member.
   */
  open(workspace: string, person: { id: string; name: string }, name: string): Promise<AgentAccount>;
  /** The agent with this id in the organization, whoever it acts for: the caller compares `person`. */
  of(workspace: string, id: string): Promise<AgentAccount | undefined>;
  /** The person's agent in the organization, if they have one. */
  forPerson(workspace: string, person: string): Promise<AgentAccount | undefined>;
  /** Gives the agent another name: refused when it is a member's name. */
  rename(workspace: string, id: string, name: string): Promise<AgentAccount>;
  /** Whether a name is a member's in the organization, so that no agent takes it (decision 0043). */
  isMemberName(workspace: string, name: string): Promise<boolean>;
  /** The organization's agents, for its administrators. */
  list(workspace: string): Promise<AgentAccount[]>;
  /** Those of these ids that are agents of the organization, named "Mochi · Ada's agent", for where a member's name would be shown. */
  people(workspace: string, ids: string[]): Promise<Person[]>;
}

/** The accounts module provides it when the deployment has accounts. */
export const AGENT_ACCOUNTS = token<AgentAccounts>("workspace.agent-accounts", "the accounts of people's Workspace Agents");

/** How far a person's agent may go in one app: not at all, only reading, or changing too (decision 0042). */
export type AgentAppAccess = "off" | "read" | "change";

/** The most an agent may do in an app now, with the rule that says so and the level that set it. */
export interface AgentLimit {
  access: AgentAppAccess;
  /** The setting that holds the rule, such as `copilot.agentAppDrive`. */
  rule?: string;
  /** Who set it: `deployment`, `organization`, `group`, `person` or `default`. */
  level?: string;
  /** Why the agent may do nothing at all, when that is not a rule: it is suspended, or not this person's. */
  reason?: string;
}

/**
 * What narrows a person's agent below its person, for the authorization service to apply to every resource it
 * decides about: the module that keeps the agents' rules registers it. The agent a context names is checked here too,
 * so a decision about an agent is never taken without whoever keeps agents.
 */
export interface AgentLimits {
  /** The most `context.actor.agent` may do now in the resources of `module`, the first part of a resource type. */
  limit(context: ExecutionContext, module: string): Promise<AgentLimit>;
}

/** The label wherever an agent is shown: its name, then whose agent it is. */
export const agentLabel = (name: string, person: string) => `${name} · ${person}'s agent`;
