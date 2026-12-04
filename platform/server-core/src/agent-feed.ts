import type { AgentRuleView } from "@open-workspace/core/agent-activity";
import type { AgentFace } from "@open-workspace/core/agent-face";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ActivitySkillRef } from "@open-workspace/core/skills";
import { token } from "./module.ts";

/*
 * What the module that runs people's Workspace Agents tells "My agents" (AGP-040; decision 0069, item 7). The page is
 * the identity module's and is made from the audit record; the audit says what was called and how it ended, and not
 * why the agent started, what it decided without calling anything, or what waits for its person. The module that runs
 * the agent knows those, and says them here. Identity looks the feed up when it is asked, and works without it: where
 * no module runs an inside agent, or it is turned off, the page lists the outside agents and what the audit holds.
 * The feed never asks identity for anything.
 */

/** Where the agent's work on its own stands, in words for programs; the page says it from `state`. */
export interface InsideAgentWork {
  state: string;
  reason: string;
  /** The agent itself, for where no account of it is kept: a workspace without accounts has one person and their agent. */
  agent?: { id: string; name: string };
}

/** What the agent's module knows of one step that the audit does not, or of a step that called nothing. */
export interface AgentWorkNote {
  id: string;
  /** The task it belongs to, as the audit names the agent's run: the chain its calls carry. */
  task: string;
  /** The request id of the call it is about, when it is about one the pipeline took. */
  requestId?: string;
  at: number;
  capability?: string;
  title: string;
  /** `waiting`: a proposal waits for its person. `decided`: the agent decided without calling anything. */
  outcome: "done" | "refused" | "failed" | "waiting" | "decided";
  /** What started it: `schedule`, `event`, `routine`, `flow`, `person` or `conversation`, with the routine's or event's name. */
  source: { kind: string; name?: string };
  reason?: string;
  rule?: { key: string; level: string };
  /** The proposal that waits, by its id. */
  request?: string;
  resource?: ResourceRef;
  /** What the agent read to decide, when it decided without a call. */
  sources?: ResourceRef[];
  /** The hosting or managing skill the appointed agent used (AX4; AGH-020). */
  skill?: ActivitySkillRef;
}

export interface InsideAgentFeed {
  /** The person's existing agent, without starting its work or creating an agent for a reader. */
  identity?(workspace: string, person: string): Promise<{ id: string; name: string; face?: AgentFace } | undefined>;
  /** Where the person's agent stands in its work on its own, or nothing when they have none. */
  work(context: ExecutionContext): Promise<InsideAgentWork | undefined>;
  /** The rules in effect for the person's agent, each with the level that set it and whether it is locked (decision 0042, item 5). */
  rules(context: ExecutionContext): Promise<AgentRuleView[]>;
  /** The agent's notes on its person's tasks, the latest first: all of those tasks' when `tasks` is given, else those before `before`. */
  notes(workspace: string, person: string, filter: { tasks?: string[]; before?: number; limit: number }): Promise<AgentWorkNote[]>;
}

/** Looked up when used: the module that provides it starts after identity, which it needs. */
export const INSIDE_AGENT_FEED = token<InsideAgentFeed>("workspace.inside-agent-feed", "what the inside agent's module tells My agents", "on-use");
