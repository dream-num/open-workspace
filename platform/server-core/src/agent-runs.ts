import type { ExecutionContext } from "@open-workspace/core/context";
import type { ChatTaskState } from "./chat-posts.ts";
import { token } from "./module.ts";

export interface AgentRunRequest {
  /** The mention task this request belongs to. */
  task: string;
  prompt: string;
  connector: string;
  /** The only outside tools for this run, by their names on this connector. */
  operations: readonly string[];
}

export type AgentRunUpdate =
  | { state: Exclude<ChatTaskState, "waiting_for_input" | "completed" | "failed"> }
  | { state: "waiting_for_input"; question: string }
  | { state: "completed"; answer: string }
  | { state: "failed"; reason: string };

export interface AgentRuns {
  /** Run as the person in context, reporting progress and the final answer to the originating task. */
  start(request: AgentRunRequest, context: ExecutionContext, report: (update: AgentRunUpdate) => Promise<void>, signal?: AbortSignal): Promise<void>;
}

export const AGENT_RUNS = token<AgentRuns>("workspace.agent-runs", "run a person's Workspace Agent with one connector's allowed tools");
