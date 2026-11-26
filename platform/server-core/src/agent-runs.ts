import type { ExecutionContext } from "@open-workspace/core/context";
import type { ChatTaskState } from "./chat-posts.ts";
import { token } from "./module.ts";

export type AgentRunRequest = {
  /** The mention task this request belongs to. */
  task: string;
  prompt: string;
} & (
  | { connector: string; operations: readonly string[]; tools?: never }
  | { tools: "own"; connector?: never; operations?: never }
);

export type AgentRunUpdate =
  | { state: Exclude<ChatTaskState, "waiting_for_input" | "completed" | "failed"> }
  | { state: "waiting_for_input"; question: string }
  | { state: "completed"; answer: string }
  | { state: "failed"; reason: string };

export interface AgentRuns {
  /** Return no_model before running or reporting anything if no model is configured. */
  start(request: AgentRunRequest, context: ExecutionContext, report: (update: AgentRunUpdate) => Promise<void>, signal?: AbortSignal): Promise<void | { reason: "no_model" }>;
}

export const AGENT_RUNS = token<AgentRuns>("workspace.agent-runs", "run a person's Workspace Agent with its own tools or one connector's allowed operations");
