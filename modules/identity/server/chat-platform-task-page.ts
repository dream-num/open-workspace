import { platformAgentRunTask, platformTaskCapabilities as ops, type PlatformAgentRunTask, type PlatformTaskAnswer, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { AgentRuns } from "@open-workspace/server-core/agent-runs";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";

const missing = () => new WorkspaceError("not_found", "There is no such platform task of yours.");
const unavailable = () => new WorkspaceError("not_configured", "The Workspace Agent answer service is unavailable.");
const notWaiting = () => new WorkspaceError("conflict", "The task is not waiting for that answer.");

/** What the agent's run keeps in its task's checkpoint while it waits (`chat-platform-agent-updates.ts`). */
export interface WaitingCheckpoint { question?: string; ask?: string }

/** Hands the owner's decision to the run. The browser server's stand-in replaces it for its own synthetic task. */
export type HandOverAnswer = (task: PlatformTaskView, decision: PlatformTaskAnswer, owner: ExecutionContext) => Promise<void>;

/**
 * The production hand-over: AP6's `AGENT_RUNS.answer` settles the approval as its person, as Chat's mention tasks
 * do, and the task, which released its attempt while it waited, is woken to follow the run to its answer.
 */
export function answerThroughRuns(runs: () => AgentRuns | undefined, tasks: Tasks): HandOverAnswer {
  return async (task, { ask, allow }, owner) => {
    const agent = runs();
    if (!agent?.answer) throw unavailable();
    await agent.answer({ task: task.id, ask, allow }, owner);
    await tasks.wake(task.id);
  };
}

/** A cancelled task whose run waits on a question stops that run too, which no attempt of the task will follow again. */
export async function stopWaitingRun(runs: AgentRuns | undefined, id: string, owner: ExecutionContext) {
  await runs?.start({ task: id, prompt: "", tools: "own" }, owner, async () => {}, AbortSignal.abort(new Error("cancelled")));
}

export function privateTaskCapabilities(records: Pick<TaskRepository, "get">, store: ChatPlatformRepository, tasks: Tasks, handOver?: HandOverAnswer,
  runs?: () => AgentRuns | undefined): Capability[] {
  async function read(id: string, as: ExecutionContext): Promise<PlatformTaskView> {
    if (as.actor.kind !== "person" || as.actor.agent || as.delegation) throw missing();
    const task = await records.get(id);
    if (task?.kind !== platformAgentRunTask || task.workspace !== as.workspace || task.actor.kind !== "person" || task.actor.id !== as.actor.id) throw missing();
    const { installationId, deliveryId } = task.input as PlatformAgentRunTask;
    const installation = await store.installation(as.workspace, installationId);
    const delivery = installation && await store.delivery(installationId, deliveryId);
    if (!installation || delivery?.outcome !== "mention" || delivery.state !== "handed" || !delivery.mention) throw missing();
    const { question, ask } = (task.checkpoint ?? {}) as WaitingCheckpoint;
    let state: PlatformTaskView["state"] = task.state;
    if (!finished(task.state)) {
      if (task.cancelRequested) state = "cancelling";
      else if (typeof question === "string") state = "waiting_for_input";
    }
    return { id, state, platform: installation.platform, installation: installation.appName,
      conversation: delivery.mention.conversation, mention: delivery.mention.text,
      ...(state === "waiting_for_input" && { question, ...(typeof ask === "string" && { ask }) }) };
  }
  return [
    { definition: ops.get, run: ({ id }, as) => read(String(id), as) },
    { definition: ops.answer, retainResult: false, async run({ id, ask, allow }, as) {
      const task = await read(String(id), as);
      // Only the approval the run waits on now is decided: a question without one, or an earlier one, is not.
      if (task.state !== "waiting_for_input" || task.ask === undefined || task.ask !== ask) throw notWaiting();
      if (!handOver) throw unavailable();
      try { await handOver(task, { id: task.id, ask: task.ask, allow: allow === true }, as); }
      catch (cause) {
        if (isWorkspaceError(cause) && cause.code === "not_configured") throw unavailable();
        if (isWorkspaceError(cause) && cause.code === "conflict") throw notWaiting();
        throw new WorkspaceError("unavailable", "The Workspace Agent could not receive the answer.");
      }
      return read(task.id, as);
    } },
    { definition: ops.cancel, retainResult: false, async run({ id }, as) {
      const task = await read(String(id), as);
      // The queue aborts the signal passed to AGENT_RUNS.start on the worker holding this task.
      const cancelled = await tasks.cancel(task.id);
      // A task that waited on its person had released its attempt: nothing aborts the run but this.
      if (task.ask !== undefined && cancelled?.state === "cancelled") await stopWaitingRun(runs?.(), task.id, as).catch(() => undefined);
      return read(task.id, as);
    } },
  ];
}
