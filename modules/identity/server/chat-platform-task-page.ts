import { setTimeout as wait } from "node:timers/promises";
import { platformAgentRunTask, platformTaskCapabilities as ops, type PlatformAgentRunTask, type PlatformTaskAnswer, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { finished, type TaskState } from "@open-workspace/core/task";
import type { AgentRuns } from "@open-workspace/server-core/agent-runs";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";

const missing = () => new WorkspaceError("not_found", "There is no such platform task of yours.");
const unavailable = () => new WorkspaceError("not_configured", "The Workspace Agent answer service is unavailable.");
const notWaiting = () => new WorkspaceError("conflict", "The task is not waiting for that answer.");

/** What the agent's run keeps in its task's checkpoint while it waits (`chat-platform-agent-updates.ts`). */
export interface WaitingCheckpoint { question?: string; ask?: string; input?: unknown; follow?: true; kept?: string; posting?: true }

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
    await wakeReleased(tasks, task.id);
  };
}

/**
 * Wake a task that gave its worker back to wait. An attempt still under way looks at the run again before it waits,
 * and finds an answer given before that look; one given after it is found here, once the attempt has let go.
 */
export async function wakeReleased(tasks: Tasks, id: string) {
  for (let tries = 0; tries < 100; tries++) {
    const state = (await tasks.get(id))?.state;
    if (state !== "running" && state !== "waiting") return;
    // The worker can park between this read and the conditional wake.
    if (await tasks.wake(id)) return;
    await wait(50);
  }
}

/** Stop the run a platform task follows, as its person: a parked run is otherwise left waiting on its question. */
export async function stopWaitingRun(runs: AgentRuns | undefined, id: string, owner: ExecutionContext) {
  await runs?.start({ task: id, prompt: "", tools: "own" }, owner, async () => {}, AbortSignal.abort(new Error("cancelled")));
}

export function privateTaskCapabilities(records: Pick<TaskRepository, "get">, store: ChatPlatformRepository, tasks: Tasks, handOver?: HandOverAnswer,
  runs?: () => AgentRuns | undefined, grants?: Pick<PlatformGrantRepository, "choosePost">, now: () => number = Date.now): Capability[] {
  async function read(id: string, as: ExecutionContext): Promise<PlatformTaskView> {
    if (as.actor.kind !== "person" || as.actor.agent || as.delegation) throw missing();
    const task = await records.get(id);
    if (task?.kind !== platformAgentRunTask || task.workspace !== as.workspace || task.actor.kind !== "person" || task.actor.id !== as.actor.id) throw missing();
    const { installationId, deliveryId } = task.input as PlatformAgentRunTask;
    const installation = await store.installation(as.workspace, installationId);
    const delivery = installation && await store.delivery(installationId, deliveryId);
    if (!installation || delivery?.outcome !== "mention" || delivery.state !== "handed" || !delivery.mention) throw missing();
    const { question, ask, input, kept, posting } = (task.checkpoint ?? {}) as WaitingCheckpoint;
    let state: PlatformTaskView["state"] = task.state;
    if (!finished(task.state)) {
      if (task.cancelRequested) state = "cancelling";
      else if (typeof question === "string") state = "waiting_for_input";
    }
    return { id, state, platform: installation.platform, installation: installation.appName,
      conversation: delivery.mention.conversation, mention: delivery.mention.text,
      ...(state === "waiting_for_input" && { question, ...(typeof ask === "string" && { ask }), ...(input !== undefined && { input: JSON.stringify(input, null, 2) }) }),
      // The answer kept for this person alone, and whether it may still be posted where they asked.
      ...(typeof kept === "string" && { answer: kept }), ...(posting && !finished(task.state) && !task.cancelRequested && { post: true as const }),
      installationId, deliveryId } as PlatformTaskView & { installationId: string; deliveryId: string };
  }
  const shown = ({ installationId: _installation, deliveryId: _delivery, ...view }: PlatformTaskView & { installationId?: string; deliveryId?: string }) => view;
  return [
    { definition: ops.get, run: async ({ id }, as) => shown(await read(String(id), as)) },
    { definition: ops.post, retainResult: false, async run({ id }, as) {
      const task = await read(String(id), as) as PlatformTaskView & { installationId: string; deliveryId: string };
      // Only the person the task runs for, and only while the kept answer may still be posted (section 11 item 28).
      if (!task.post) throw new WorkspaceError("conflict", "This task has no answer that may still be posted.");
      if (!grants) throw unavailable();
      await grants.choosePost(task.installationId, task.deliveryId, now());
      await wakeReleased(tasks, task.id);
      return shown(await read(task.id, as));
    } },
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
      return shown(await read(task.id, as));
    } },
    { definition: ops.cancel, retainResult: false, async run({ id }, as) {
      const task = await read(String(id), as);
      const agent = runs?.();
      const stored = await records.get(task.id);
      if (task.ask !== undefined && agent && stored?.state === "waiting" && (stored.checkpoint as { follow?: boolean } | undefined)?.follow) {
        // The task gave its worker back to wait on this person. The run is stopped, and the task, woken, follows it to
        // its cancellation and shows that in the thread under the bot's reply grant.
        await stopWaitingRun(agent, task.id, as);
        await wakeReleased(tasks, task.id);
        const { question: _question, ask: _ask, input: _input, ...view } = shown(await read(task.id, as));
        return finished(view.state as TaskState) ? view : { ...view, state: "cancelling" };
      }
      // The queue aborts the signal passed to AGENT_RUNS.start on the worker holding this task. A run the task no
      // longer follows is stopped when the queue says the task ended (`chat-platform-agent-runs.ts`).
      await tasks.cancel(task.id);
      return shown(await read(task.id, as));
    } },
  ];
}
