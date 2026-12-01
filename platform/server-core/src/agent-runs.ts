import { AsyncResource } from "node:async_hooks";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { taskPrincipal } from "./agent-grants.ts";
import { agentCall } from "./agents.ts";
import type { ChatTaskState } from "./chat-posts.ts";
import { token } from "./module.ts";

export type AgentRunRequest = {
  /** The mention task this request belongs to. */
  task: string;
  prompt: string;
} & (
  /** A connector mention limits outside tools to the named operations on that connector. */
  | { connector: string; operations: readonly string[]; tools?: never }
  /** A mention of the workspace bot in an outside chat uses the person's own agent tools under that person's rules.
   * `confirmChanges` where the platform's statement of who spoke does not cover the message: every call that writes,
   * sends or deletes then waits for its person's own yes, whatever their rules allow (requirements-agent-permissions
   * 13.1, the owner on 2026-11-28). A rule that forbids still forbids. */
  | { tools: "own"; connector?: never; operations?: never; confirmChanges?: true }
);

export type AgentRunUpdate =
  | { state: Exclude<ChatTaskState, "waiting_for_input" | "completed" | "failed"> }
  /** `ask` names a pending approval of a write, which only `answer` settles. Without it the question is shown and nothing more.
   * `input` is what the asked call would be made with, shown to the person beside the question and to nobody else. */
  | { state: "waiting_for_input"; question: string; ask?: string; input?: unknown }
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

/** The owner explicitly hands a confirmed to-do to their personal agent for a private editable draft. */
export interface PersonalTodoAgent {
  /** The acting identity for reading and writing the private draft under the person's current agent rules. */
  author(context: ExecutionContext, item: string): Promise<ExecutionContext>;
  /** A current, authorized personal agent for a task-planning suggestion the employee explicitly accepts. */
  forTaskRules?(context: ExecutionContext): Promise<ExecutionContext>;
  /** Links the editable delivery and its run in the employee's existing private agent activity. */
  delivered(context: ExecutionContext, delivery: { item: string; run: string; attempt: string; file: string; title: string }): Promise<void>;
  draft(context: ExecutionContext, task: {
    item: string; title: string; notes?: string; due?: string; instruction?: string; feedback?: string; previous?: string;
  }, signal: AbortSignal, started: (run: string) => Promise<void>): Promise<{ run: string; text: string }>;
}
export const PERSONAL_TODO_AGENT = token<PersonalTodoAgent>("copilot.todo-agent", "a private draft by the employee's Workspace Agent", "on-use");

/** Employee-owned Tasks rules evaluated by the person's existing scheduled agent. */
export interface PersonalTaskRules {
  owner(workspace: string, item: string): Promise<string | undefined>;
  enabled(context: ExecutionContext): Promise<boolean>;
  run(context: ExecutionContext, acting: ExecutionContext): Promise<void>;
}
export const PERSONAL_TASK_RULES = token<PersonalTaskRules>("todos.personal-rules", "employee-owned task planning and confirmation", "on-use");

/**
 * Start a person's own agent for what they asked themselves, from inside the task of the app that carried the asking:
 * a chat platform's bot delivers a mention its speaker signed (requirements-agent-permissions, 13.1, AGP-090). The run
 * and its calls are then the person's, checked as any of theirs are, and not steps of the app's task, which would be
 * held to the items the person gave the app. `report` still runs in the caller's task, so what the app sends for the
 * run stays within that task and its receipt. The context names the person alone: a delegation is refused, and the
 * task's admitted reach, kept under symbols, is not passed on. It is refused outside an app's delegated task, and for
 * anyone but that task's person in its organization.
 */
export function startOwnRun(runs: AgentRuns, request: AgentRunRequest & { tools: "own" }, context: ExecutionContext,
  report: (update: AgentRunUpdate) => Promise<void>, signal?: AbortSignal): Promise<void | { reason: AgentRunStartReason }> {
  if (context.actor.kind !== "person" || agentCall(context)) {
    return Promise.reject(new WorkspaceError("forbidden", "Only a person's own context starts their own agent."));
  }
  // Only from inside the app's task that carried this person's asking, and for that person alone.
  const task = taskPrincipal.getStore();
  if (!task?.delegation || task.workspace !== context.workspace || task.actor.id !== context.actor.id || task.actor.kind !== context.actor.kind) {
    return Promise.reject(new WorkspaceError("forbidden", "A person's own run starts only from the app's task that carried their asking."));
  }
  const inTask = AsyncResource.bind(report);
  // The named fields alone: what a queue admitted the app's task with is kept under symbols, and stays with that task.
  const own = Object.fromEntries(Object.entries(context)) as unknown as ExecutionContext;
  // Run with no task rather than `exit()`: Node turns the storage off for exit's callback, so a report made at once,
  // before the provider's first await, would not find the task even through its binding.
  return taskPrincipal.run(undefined as unknown as ExecutionContext, () => runs.start(request, own, inTask, signal));
}
