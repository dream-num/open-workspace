import { setTimeout as wait } from "node:timers/promises";
import { defaultAiBadgeLabel } from "@open-workspace/core/ai-disclosure";
import { agentArtworkUrl } from "@open-workspace/core/agent-face";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { AiFeedbackPort } from "@open-workspace/server-core/ai-feedback";
import type { ChatPlatformConnector, PlatformMention, PlatformRequest, PlatformSent } from "@open-workspace/core/chat-platform";
import { platformTaskPage } from "@open-workspace/core/chat-platform-runs";
import { WorkspaceError } from "@open-workspace/core/errors";
import { finished } from "@open-workspace/core/task";
import type { ExecutionContext } from "@open-workspace/core/context";
import { formatMessage, loadMessageRuntime } from "@open-workspace/intl/messages";
import { startOwnRun, type AgentRuns, type AgentRunStartReason, type AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import { RetryLater, type TaskRun, type Tasks } from "@open-workspace/server-core/tasks";
import { requireLiveReply } from "./chat-platform-deliveries.ts";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";
import { platformAnswerRequest, queuePlatformRequest } from "./chat-platform-sender.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

const noModel: AgentRunStartReason = "no_model";

type Notice = { state: "queued" | "running" | "waiting" | "done" | "failed" | "cancelled" | "no_model" | "private" } | { answer: string } | { privately: string };
const poses = { queued: "thinking", running: "working", waiting: "waiting", done: "done", failed: "blocked", cancelled: "idle", no_model: "blocked", private: "done" } as const;

interface Progress {
  pending: Notice[];
  question?: string;
  /** The approval the question asks for, which the person decides on the task's page. */
  ask?: string;
  /** What the asked call would be made with, for the person's page alone. */
  input?: unknown;
  /** The answer kept for the person alone when access by the whole audience is unknown. */
  kept?: string;
  /** While set, the person may still choose on the task's page to post the kept answer to the conversation. */
  posting?: true;
  /** When the run began to wait on its person, which bounds the wait. */
  waitingSince?: number;
  /** The run once waited on its person: a later attempt follows that run again instead of only finishing its sends. */
  follow?: true;
  /** The last state posted, so that following the run again does not post it twice. */
  shown?: Extract<Notice, { state: string }>["state"];
  sending?: string;
  message?: string;
  ending?: "completed" | "failed" | "cancelled" | "no_model";
}

/**
 * The person's own context for their agent. The speaker's delegation to the bot covers the bot's replies to this
 * delivery and nothing else; the run is the person's own asking (requirements-agent-permissions 13.1, AGP-090), which
 * their agent's rules and their access decide, as a mention in the workspace's Chat is.
 */
function ownContext({ delegation: _delegation, ...person }: ExecutionContext): ExecutionContext {
  // startOwnRun passes on the named fields alone, so the app task's admitted reach does not follow.
  return person;
}

export async function reportPlatformRun(runs: AgentRuns | undefined, run: TaskRun, tasks: Tasks, store: ChatPlatformRepository,
  grants: PlatformGrantRepository, now: () => number, installation: string, connector: ChatPlatformConnector, mention: PlatformMention, workspaceUrl: string | undefined,
  waitLimitMs: number, agents?: Pick<AgentAccounts, "forPerson">, identity?: InsideAgentFeed["identity"],
  aiFeedback?: () => Pick<AiFeedbackPort, "registerOutput" | "linkChatPlatformMessage"> | undefined) {
  const { context, signal, task } = run;
  const locale = context.localization?.uiLocale === "zh-CN" ? "zh-CN" : "en-US";
  const catalog = locale === "zh-CN" ? chinese : english;
  await loadMessageRuntime();
  const progress: Progress = run.checkpoint as Progress ?? { pending: [] };

  async function build(notice: Notice): Promise<PlatformRequest> {
    const privateReply = "privately" in notice || ("state" in notice && notice.state === "no_model");
    if (privateReply && !connector.supports.privateReplies) return { kind: "unsupported", feature: "privateReplies" };
    if ("state" in notice && !privateReply && !connector.supports.states) return { kind: "unsupported", feature: "states" };
    const alone = privateReply || (connector.speakerSigned && mention.directMessage) || connector.ownConversation?.(mention);
    const account = alone ? await agents?.forPerson(context.workspace, context.actor.id) : undefined;
    const current = account?.active ? await identity?.(context.workspace, context.actor.id) : undefined;
    const profile = current?.id === account?.id ? current : undefined;
    const name = profile?.name ?? (account?.active ? account.name : undefined);
    const image = profile?.face && agentArtworkUrl(workspaceUrl, profile.face, "state" in notice ? poses[notice.state] : "done");
    const target = {
      conversation: mention.conversation,
      thread: mention.thread,
      ...(mention.directMessage && { directMessage: true }),
      ...(name && { personalAgent: { name, ...(image && { image }) } }),
      aiDisclosure: { label: defaultAiBadgeLabel(locale), ...(name ? { agentName: name } : {}), locale },
    };
    if ("answer" in notice) return platformAnswerRequest(connector, { ...target, text: notice.answer }, workspaceUrl);
    const params = { agent: name ?? catalog["identity.platformAgent.defaultName"], named: name ? "yes" : "no" };
    let url = "";
    if ("privately" in notice || notice.state === "waiting") {
      if (!workspaceUrl) throw new WorkspaceError("not_configured", "The public workspace URL is missing.");
      url = new URL(platformTaskPage(task.id), workspaceUrl).href;
    }
    const noticeTarget = url ? { ...target, actionUrl: url } : target;
    if ("privately" in notice) {
      const text = formatMessage(locale, catalog["identity.platformAgent.privateAnswer"], { ...params, answer: notice.privately, url });
      return connector.private(noticeTarget, mention.speaker, text);
    }
    const text = formatMessage(locale, catalog[`identity.platformAgent.${notice.state}`], { ...params, url });
    if (notice.state === "no_model") return connector.private(noticeTarget, mention.speaker, text);
    return connector.state(noticeTarget, { state: notice.state === "private" ? "done" : notice.state, text }, connector.supports.editAnswer ? progress.message : undefined);
  }

  async function deliver() {
    for (const notice of progress.pending.slice()) {
      signal.throwIfAborted();
      if (!progress.sending) {
        const request = await build(notice);
        await store.atomically(async tx => {
          await requireLiveReply(tx, grants, tasks, context, installation, mention.deliveryId, now(), true);
          const child = await queuePlatformRequest(tasks, context, installation, request, mention.deliveryId);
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
        if ("state" in notice && notice.state !== "no_model" && notice.state !== "private") {
          progress.message ??= result.message;
          progress.shown = notice.state;
        }
        if ("answer" in notice) {
          const feedbackPort = aiFeedback?.();
          if (feedbackPort) {
            await feedbackPort.registerOutput({
              workspace: context.workspace,
              outputId: task.id,
              outputKind: "chat_platform_reply",
              app: "copilot",
              useId: "copilot.chat",
              ...(context.correlationId ? { correlationId: context.correlationId } : {}),
              recipientUserId: context.actor.id,
              outputText: notice.answer,
            }).catch(() => undefined);
            await feedbackPort.linkChatPlatformMessage({
              workspace: context.workspace,
              installationId: installation,
              conversation: mention.conversation,
              platformMessageId: result.message,
              outputId: task.id,
              outputKind: "chat_platform_reply",
              runId: task.id,
            }).catch(() => undefined);
          }
        }
      }
      delete progress.sending;
      progress.pending.shift();
      await run.saveCheckpoint(progress);
    }
  }

  async function update(notices: Notice[], ending?: Progress["ending"], waiting?: { question: string; ask?: string; input?: unknown }, keep?: string) {
    signal.throwIfAborted();
    if (progress.ending) return;
    if (waiting?.ask !== undefined && waiting.ask !== progress.ask) progress.waitingSince = now();
    progress.question = waiting?.question;
    progress.ask = waiting?.ask;
    if (waiting?.input !== undefined) progress.input = waiting.input;
    else delete progress.input;
    if (!waiting?.ask) delete progress.waitingSince;
    // A kept answer waits for its person's choice as an approval does, and as long.
    if (keep !== undefined) {
      progress.kept = keep;
      progress.posting = true;
      progress.waitingSince = now();
    }
    if (ending) delete progress.posting;
    if (waiting?.ask !== undefined) progress.follow = true;
    progress.pending = notices;
    progress.ending = ending;
    await run.saveCheckpoint(progress);
    await deliver();
  }

  async function report(updateFromAgent: AgentRunUpdate) {
    switch (updateFromAgent.state) {
      case "completed": {
        // Following the run again after its answer was kept reports it again: it is kept already.
        if (progress.kept !== undefined) return;
        // A signed speaker proves who asked, never that everyone in the room can read the same data.
        // Unknown provenance is private too. Only a proven one-to-one chat can skip the sharing decision.
        const personal = connector.speakerSigned && mention.directMessage;
        if (!personal && updateFromAgent.read?.length !== 0) {
          return update([{ state: "private" }, { privately: updateFromAgent.answer }], undefined, undefined, updateFromAgent.answer);
        }
        return update([{ state: "done" }, { answer: updateFromAgent.answer }], "completed");
      }
      case "failed": return update([{ state: "failed" }], "failed");
      case "cancelled": return update([{ state: "cancelled" }], "cancelled");
      case "waiting_for_input": {
        const { question, ask, input } = updateFromAgent;
        // Following the run again repeats the question it still waits on; the thread has it already.
        if (progress.shown === "waiting" && progress.question === question && progress.ask === ask) return;
        return update([{ state: "waiting" }], undefined, { question, ...(ask !== undefined && { ask }), ...(input !== undefined && { input }) });
      }
      default: {
        const state = updateFromAgent.state;
        if (progress.shown === state && progress.question === undefined) return;
        return update([{ state }]);
      }
    }
  }

  const first = !run.checkpoint;
  if (first) await run.saveCheckpoint(progress);
  // Resume committed sends after a lost lease or a release.
  else await deliver();
  async function follow(stop = false) {
    let refusal: void | { reason: AgentRunStartReason } = undefined;
    let reports = Promise.resolve();
    const inOrder = (notice: AgentRunUpdate) => (reports = reports.then(() => report(notice)));
    try {
      // A stop is a cancellation the run reports, as the queue's own cancellation is.
      refusal = runs ? await startOwnRun(runs, { task: task.id, prompt: mention.text, tools: "own",
        // A platform that does not prove the speaker with the message: every change waits for the person's own yes.
        ...(connector.speakerSigned !== true ? { confirmChanges: true as const } : {}) }, ownContext(context), inOrder,
        stop ? AbortSignal.abort(new Error("cancelled")) : signal) : { reason: noModel };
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

  // A kept answer is posted only when its person chose so on the task's page, which keeps that choice with the
  // delivery; otherwise it stays theirs once the wait runs out. Neither follows the run again: it has answered.
  if (!progress.ending && progress.posting && !first) {
    if (await grants.postChosen(installation, mention.deliveryId)) await update([{ state: "done" }, { answer: progress.kept! }], "completed");
    else if (progress.waitingSince !== undefined && now() - progress.waitingSince >= waitLimitMs) await update([], "completed");
  }
  // A provider follows a run again by its task id once it reported that the run waits on its person (AP6). Before
  // that, starting it again after a lost lease could repeat what it already did, so the task ends instead.
  if (!progress.ending && !progress.posting && (first || progress.follow)) {
    // Follow until the run ends, or until it still waits on the approval it waited on before this look: an answer
    // given while this attempt was posting the waiting state, before it could be woken, is found here.
    for (let looks = 0; looks < 10 && !progress.ending; looks++) {
      const asked = progress.ask;
      await follow();
      if (progress.ask === undefined || progress.ask === asked) break;
    }
    // The wait is over and nobody answered: the run, still waiting on the same approval, is stopped.
    if (!progress.ending && progress.ask !== undefined && progress.waitingSince !== undefined && now() - progress.waitingSince >= waitLimitMs) {
      await follow(true);
    }
  }

  // The run waits on its person's decision: the attempt gives its worker back until the page wakes it, or until the
  // wait runs out and the next attempt stops the run.
  if (!progress.ending && (progress.ask !== undefined || progress.posting) && progress.waitingSince !== undefined) {
    throw new RetryLater("Waiting for the person to answer their agent's question.", Math.max(0, progress.waitingSince + waitLimitMs - now()));
  }
  if (!progress.ending) await update([{ state: "failed" }], "failed");
  if (progress.ending === "failed") throw new WorkspaceError("precondition_failed", "The Workspace Agent could not finish the task.");
  if (progress.ending === "no_model") throw new WorkspaceError("not_configured", "The Workspace Agent is unavailable.");
  if (progress.ending === "cancelled") {
    await tasks.cancel(task.id);
    throw new WorkspaceError("conflict", "The Workspace Agent cancelled the task.");
  }
}
