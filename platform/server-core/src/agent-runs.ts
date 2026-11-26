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

/** An outside platform asking for the person's Workspace Agent with its usual tools (AP8). */
export interface OwnToolsRunRequest {
  task: string;
  prompt: string;
  tools: "own";
  connector?: never;
  operations?: never;
}

export type AgentRunStartRequest = AgentRunRequest | OwnToolsRunRequest;

export interface AgentRunNotStarted {
  reason: "no_model";
}

export type AgentRunUpdate =
  | { state: Exclude<ChatTaskState, "waiting_for_input" | "completed" | "failed"> }
  | { state: "waiting_for_input"; question: string; ask: string }
  | { state: "completed"; answer: string }
  | { state: "failed"; reason: string };

export interface AgentRuns {
  /** Run as the person in context, reporting progress and the final answer to the originating task. */
  start(request: AgentRunStartRequest, context: ExecutionContext, report: (update: AgentRunUpdate) => Promise<void>, signal?: AbortSignal): Promise<void | AgentRunNotStarted>;
  /** Settle a pending write approval as its requesting person. A stale ask is a conflict. */
  answer(decision: { task: string; ask: string; allow: boolean }, context: ExecutionContext): Promise<void>;
}

export const AGENT_RUNS = token<AgentRuns>("workspace.agent-runs", "run a person's Workspace Agent and answer its approval questions");
