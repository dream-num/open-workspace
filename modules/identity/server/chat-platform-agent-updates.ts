import { setTimeout as wait } from "node:timers/promises";
import type { ChatPlatformConnector, PlatformMention, PlatformRequest, PlatformSent } from "@open-workspace/core/chat-platform";
import { platformTaskPage } from "@open-workspace/core/chat-platform-runs";
import { WorkspaceError } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { AgentRuns, AgentRunStartReason, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import type { TaskRun, Tasks } from "@open-workspace/server-core/tasks";
import { requireLiveReply } from "./chat-platform-deliveries.ts";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";
import { platformAnswerRequest, queuePlatformRequest } from "./chat-platform-sender.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

const noModel: AgentRunStartReason = "no_model";

type Notice = { state: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled" | "no_model" } | { answer: string };

interface Progress {
  pending: Notice[];
  question?: string;
  sending?: string;
  message?: string;
  ending?: "completed" | "failed" | "cancelled" | "no_model";
}

export async function reportPlatformRun(runs: AgentRuns | undefined, run: TaskRun, tasks: Tasks, store: ChatPlatformRepository,
  grants: PlatformGrantRepository, now: () => number, installation: string, connector: ChatPlatformConnector, mention: PlatformMention, workspaceUrl: string | undefined) {
  const { context, signal, task } = run;
  const target = { conversation: mention.conversation, thread: mention.thread };
  const catalog = context.localization?.uiLocale === "zh-CN" ? chinese : english;
  const progress: Progress = run.checkpoint as Progress ?? { pending: [] };

  function build(notice: Notice): PlatformRequest {
    if ("answer" in notice) return platformAnswerRequest(connector, { ...target, text: notice.answer }, workspaceUrl);
    let text = catalog[`identity.platformAgent.${notice.state}`];
    if (notice.state === "waiting") {
      if (!workspaceUrl) throw new WorkspaceError("not_configured", "The public workspace URL is missing.");
      text = text.replace("{url}", new URL(platformTaskPage(task.id), workspaceUrl).href);
    }
    if (notice.state === "no_model") return connector.private(target, mention.speaker, text);
    if (!connector.supports.states) return { kind: "unsupported", feature: "states" };
    return connector.state(target, { state: notice.state, text }, connector.supports.editAnswer ? progress.message : undefined);
  }

  async function deliver() {
    for (const notice of progress.pending.slice()) {
      signal.throwIfAborted();
      if (!progress.sending) {
        await store.atomically(async tx => {
          await requireLiveReply(tx, grants, tasks, context, installation, mention.deliveryId, now(), true);
          const child = await queuePlatformRequest(tasks, context, installation, build(notice), mention.deliveryId);
          if ("id" in child) progress.sending = child.id;
          await run.saveCheckpoint(progress);
        });
      }
      if (progress.sending) {
        let child = await tasks.get(progress.sending);
        while (child && !finished(child.state)) {
          // Match the workspace's task follower. The sender owns rate limits and retries on its own queue.
          await wait(100, undefined, { signal });
          child = await tasks.get(progress.sending);
        }
        const result = child?.output as PlatformSent | undefined;
        if (child?.state !== "done" || !result || !("message" in result)) {
          throw new WorkspaceError("precondition_failed", "The chat platform could not deliver the agent update.");
        }
        if ("state" in notice && notice.state !== "no_model") progress.message ??= result.message;
      }
      delete progress.sending;
      progress.pending.shift();
      await run.saveCheckpoint(progress);
    }
  }

  async function update(notices: Notice[], ending?: Progress["ending"], question?: string) {
    signal.throwIfAborted();
    if (progress.ending) return;
    progress.question = question;
    progress.pending = notices;
    progress.ending = ending;
    await run.saveCheckpoint(progress);
    await deliver();
  }

  async function report(updateFromAgent: AgentRunUpdate) {
    switch (updateFromAgent.state) {
      case "completed": return update([{ state: "done" }, { answer: updateFromAgent.answer }], "completed");
      case "failed": return update([{ state: "failed" }], "failed");
      case "cancelled": return update([{ state: "cancelled" }], "cancelled");
      case "waiting_for_input": return update([{ state: "waiting" }], undefined, updateFromAgent.question);
      default: return update([{ state: updateFromAgent.state }]);
    }
  }

  if (run.checkpoint) {
    // Resume committed sends after a lost lease. Starting the provider again could repeat actions it already took.
    await deliver();
  } else {
    await run.saveCheckpoint(progress);
    let refusal: void | { reason: AgentRunStartReason } = undefined;
    let reports = Promise.resolve();
    const inOrder = (notice: AgentRunUpdate) => (reports = reports.then(() => report(notice)));
    try {
      refusal = runs ? await runs.start({ task: task.id, prompt: mention.text, tools: "own" }, context, inOrder, signal) : { reason: noModel };
    } catch {
      signal.throwIfAborted();
    }
    try {
      await reports;
    } catch {
      signal.throwIfAborted();
      // A send that failed is still in the checkpoint. Its failure must not overwrite the pending update.
      throw new WorkspaceError("precondition_failed", "The chat platform could not deliver the agent update.");
    }
    if (refusal?.reason === noModel) await update([{ state: "no_model" }], "no_model");
  }

  if (!progress.ending) await update([{ state: "failed" }], "failed");
  if (progress.ending === "failed") throw new WorkspaceError("precondition_failed", "The Workspace Agent could not finish the task.");
  if (progress.ending === "no_model") throw new WorkspaceError("not_configured", "The Workspace Agent is unavailable.");
  if (progress.ending === "cancelled") {
    await tasks.cancel(task.id);
    throw new WorkspaceError("conflict", "The Workspace Agent cancelled the task.");
  }
}
