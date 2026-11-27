import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ChatTaskState } from "./chat-posts.ts";
import { token } from "./module.ts";

export type AgentRunRequest = {
  /** The mention task this request belongs to. */
  task: string;
  prompt: string;
} & (
  /** A connector mention limits outside tools to the named operations on that connector. */
  | { connector: string; operations: readonly string[]; tools?: never }
  /** A mention of the workspace bot in an outside chat uses the person's own agent tools under that person's rules. */
  | { tools: "own"; connector?: never; operations?: never }
);

export type AgentRunUpdate =
  | { state: Exclude<ChatTaskState, "waiting_for_input" | "completed" | "failed"> }
  /** `ask` names a pending approval of a write, which only `answer` settles. Without it the question is shown and nothing more. */
  | { state: "waiting_for_input"; question: string; ask?: string }
  /** Complete sources beyond the prompt. Omit when unknown. An empty list means the prompt alone. */
  | { state: "completed"; answer: string; read?: readonly ResourceRef[] }
  | { state: "failed"; reason: string };

export const agentRunStartReasons = ["no_model"] as const;
export type AgentRunStartReason = (typeof agentRunStartReasons)[number];

export interface AgentRuns {
  /**
   * Run as the person in context, reporting progress and the final answer to the originating task.
   * Return `no_model` before starting if no model is configured. A mentioned tool uses this answer to report the missing model.
   */
  start(request: AgentRunRequest, context: ExecutionContext, report: (update: AgentRunUpdate) => Promise<void>, signal?: AbortSignal): Promise<void | { reason: AgentRunStartReason }>;
  /** Settle a pending write approval as its requesting person. A stale ask is a conflict. Absent where runs take no approvals. */
  answer?(decision: { task: string; ask: string; allow: boolean }, context: ExecutionContext): Promise<void>;
}

export const AGENT_RUNS = token<AgentRuns>("workspace.agent-runs", "run a person's Workspace Agent with its own tools or one connector's allowed operations");
