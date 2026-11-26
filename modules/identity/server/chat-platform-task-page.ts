import { platformAgentRunTask, platformTaskCapabilities as ops, type PlatformAgentRunTask, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";

const missing = () => new WorkspaceError("not_found", "There is no such platform task of yours.");
const unavailable = () => new WorkspaceError("not_configured", "The Workspace Agent answer service is unavailable.");
const notWaiting = () => new WorkspaceError("conflict", "The task is not waiting for an answer.");

type HandOverAnswer = (task: PlatformTaskView, text: string, owner: ExecutionContext) => Promise<void>;

export function privateTaskCapabilities(records: Pick<TaskRepository, "get">, store: ChatPlatformRepository, tasks: Tasks, handOver?: HandOverAnswer): Capability[] {
  async function read(id: string, as: ExecutionContext): Promise<PlatformTaskView> {
    if (as.actor.kind !== "person" || as.actor.agent || as.delegation) throw missing();
    const task = await records.get(id);
    if (task?.kind !== platformAgentRunTask || task.workspace !== as.workspace || task.actor.kind !== "person" || task.actor.id !== as.actor.id) throw missing();
    const { installationId, deliveryId } = task.input as PlatformAgentRunTask;
    const installation = await store.installation(as.workspace, installationId);
    const delivery = installation && await store.delivery(installationId, deliveryId);
    if (!installation || delivery?.outcome !== "mention" || delivery.state !== "handed" || !delivery.mention) throw missing();
    const question = (task.checkpoint as { question?: string } | undefined)?.question;
    let state: PlatformTaskView["state"] = task.state;
    if (!finished(task.state)) {
      if (task.cancelRequested) state = "cancelling";
      else if (typeof question === "string") state = "waiting_for_input";
    }
    return { id, state, platform: installation.platform, installation: installation.appName,
      conversation: delivery.mention.conversation, mention: delivery.mention.text, ...(state === "waiting_for_input" && { question }) };
  }
  return [
    { definition: ops.get, run: ({ id }, as) => read(String(id), as) },
    { definition: ops.answer, retainResult: false, async run({ id, answer: text }, as) {
      const task = await read(String(id), as);
      if (task.state !== "waiting_for_input") throw notWaiting();
      if (!handOver) throw unavailable();
      try { await handOver(task, String(text), as); }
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
      await tasks.cancel(task.id);
      return read(task.id, as);
    } },
  ];
}
