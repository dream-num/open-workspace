import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { chatTaskStates, type AnswerKept } from "@open-workspace/core/mention-task";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { outsideAudience, type ChatPosts } from "@open-workspace/server-core/chat-posts";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import type { MentionTaskStart } from "@open-workspace/server-core/mention-tasks";
import type { Requests } from "@open-workspace/server-core/requests";
import { backoff, RetryLater, type Tasks, type TaskRun } from "@open-workspace/server-core/tasks";
import { mentionReach, type startMentionDispatch } from "./mention-dispatch.ts";
import { endedMention, mentionMessage, mentionViews, readableFiles, shareableFiles, taskReads } from "./mention-view.ts";
import { hasRemoteConflict, remoteMentionConflict, type AutomationRepository, type StoredMentionTask } from "./repository.ts";

const RUN = "automation.mentiontask.run";
const unconfirmedCancellation = "The outside agent has not confirmed cancellation.";
export const mentionChanged: EventDefinition = {
  type: "automation.mentiontask.changed", version: 1, resource: "automation.mentiontask",
  description: "A task from a Chat mention changed state. Read its details with automation.mentiontask.get under the reader's access.",
  data: { type: "object", required: ["id", "state", "sequence"], additionalProperties: false,
    properties: { id: { type: "string" }, state: { enum: chatTaskStates }, sequence: { type: "integer", minimum: 0 } } },
};

interface Dependencies {
  repository: AutomationRepository;
  tasks: Tasks;
  events: Events;
  registry: CapabilityRegistry;
  mentionable: Mentionable;
  posts(): ChatPosts | undefined;
  runs(): AgentRuns | undefined;
  memberships?: Memberships;
  notifications?: Notifications;
  requests?: Requests;
  audit?: AuditRepository;
  dispatch: ReturnType<typeof startMentionDispatch>;
  now(): number;
  grantDays(workspace: string): Promise<number>;
  /** How long a task waits for its author's answer to the agent's question, in hours: `automation.mentionInputHours`. */
  inputHours?(workspace: string): Promise<number>;
}

const postTarget = (task: StoredMentionTask) => ({
  workspace: task.workspace, conversation: task.conversation, thread: task.thread, connector: task.connector, requester: task.author, task: task.id,
});

export function startMentionTasks(deps: Dependencies) {
  const { repository, tasks, events, registry, dispatch, now } = deps;
  const admitting = new AsyncLocalStorage<string>();
  const posts = () => {
    const service = deps.posts();
    if (!service) throw new WorkspaceError("not_configured", "Chat is not installed to deliver this task.");
    return service;
  };

  async function author(workspace: string, id: string): Promise<ExecutionContext> {
    const member = (await deps.memberships?.of(id))?.find(entry => entry.id === workspace);
    if (deps.memberships && (!member || member.role === "guest")) throw new WorkspaceError("forbidden", "The requester must be a member to mention an app.");
    return { workspace, actor: { id, name: id, kind: "person" }, role: member?.role, scopes: ["read", "write"], channel: "automation", requestId: randomUUID() };
  }

  function announce(task: StoredMentionTask, context: ExecutionContext) {
    return events.publish(context, mentionChanged.type, { id: task.id, state: task.state, sequence: task.sequence }, { subject: task.id });
  }

  // Waiting for the author's answer is not the agent's time: the time limit stands still, bounded by a life of its own.
  const waitsForAuthor = (task: StoredMentionTask) => task.state === "waiting_for_input" && task.waitReason === "input" && !task.reply;
  async function timeLeft(task: StoredMentionTask) {
    if (task.pausedAt !== undefined) return task.pausedAt + await (deps.inputHours?.(task.workspace) ?? 24) * 3_600_000 - now();
    return task.deadline === undefined ? Infinity : task.deadline - now();
  }
  const outOfTime = (task: StoredMentionTask) => new WorkspaceError("precondition_failed", task.pausedAt !== undefined
    ? "The author did not answer the agent's question in time." : "The outside agent exceeded the connector's time limit.");

  async function save(previous: StoredMentionTask, fields: Partial<StoredMentionTask>, context: ExecutionContext) {
    const next = { ...previous, ...fields, sequence: previous.sequence + 1 } as StoredMentionTask;
    if (waitsForAuthor(next) && next.pausedAt === undefined && next.deadline !== undefined) next.pausedAt = now();
    if (!waitsForAuthor(next) && next.pausedAt !== undefined) {
      // Resumed: the limit runs on from where it stood, the time spent waiting added to both its ends.
      const paused = Math.max(0, now() - next.pausedAt);
      if (next.deadline !== undefined) next.deadline += paused;
      if (next.dispatchStartedAt !== undefined) next.dispatchStartedAt += paused;
      delete next.pausedAt;
    }
    if (next.state !== "waiting_for_input") { delete next.waitReason; delete next.question; delete next.grantUrl; }
    if (next.waitReason !== "input") delete next.askId;
    if (!next.reply) delete next.replyMessageId;
    await repository.atomically(async store => {
      if (!await store.updateMentionTask(next, previous.sequence)) throw new RetryLater("The task changed while this attempt was running.", 0);
      if (next.state !== previous.state || next.question !== previous.question || next.askId !== previous.askId || next.waitReason !== previous.waitReason) await announce(next, context);
    });
    return next;
  }

  async function start(input: MentionTaskStart) {
    const { workspace, requester, message, connector, conversation, thread } = input;
    const existing = await repository.mentionTaskFor(workspace, message, connector);
    // A replay finishes admission if the process stopped after creating the record Identity needs to read.
    if (existing && (existing.state !== "queued" || existing.sequence !== 0 || await tasks.get(existing.id))) return;
    const context = await author(workspace, requester);
    const admitted = await deps.mentionable.get(workspace, requester, "chat", connector);
    if (!admitted) throw new WorkspaceError("forbidden", "The connector is not admitted in Chat for this author.");
    const source = deps.posts() && await mentionMessage(registry, input, context);
    if (source && (source.sender.kind !== "person" || source.sender.id !== requester || (source.thread ?? source.id) !== thread || source.removed)) return;
    const files = [...new Set(source?.files.map(file => file.id) ?? [])];
    const createdAt = now();
    const operations = admitted.kind === "mcp" ? (await repository.connector(workspace, connector))?.operations
      .filter(operation => operation.state === "allowed").map(operation => operation.name) ?? [] : undefined;
    const task: StoredMentionTask = existing ?? { id: randomUUID(), workspace, conversation, thread, message, author: requester, connector, files,
      reach: mentionReach(workspace, thread, files), operations, state: "queued", sequence: 0, createdAt, grantExpiresAt: createdAt + await deps.grantDays(workspace) * 86_400_000 };
    if (task.author !== requester || task.conversation !== conversation || task.thread !== thread) return;
    // Share the mention task id as correlationId so dispatch and task-bearer calls group into one task in audit and My agents (AGP-044, AGP-087).
    const taskContext: ExecutionContext = { ...context, correlationId: task.id };
    let caller = taskContext;
    if (admitted.kind === "agent") {
      if (!existing && !await repository.addMentionTask(task)) return;
      try {
        const grant = await admitting.run(task.id, () => dispatch.grant(task, taskContext));
        if (grant) {
          task.grant = grant.id;
          task.reach.items = grant.items;
          if (grant.replyAudience !== undefined) task.replyAudience = grant.replyAudience;
          task.endpoint = (await repository.connector(workspace, connector))?.address;
          caller = await dispatch.admittedContext(task, taskContext, grant.id);
        }
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        const failed: StoredMentionTask = { ...task, sequence: task.sequence + 1, state: "failed", reason: refusalReason(error) };
        await repository.atomically(async store => {
          if (await store.updateMentionTask(failed, task.sequence)) await announce(failed, taskContext);
        });
        return;
      }
    }
    await repository.atomically(async store => {
      if (admitted.kind === "agent") {
        task.sequence++;
        if (!await store.updateMentionTask(task, task.sequence - 1)) return;
      } else if (!await store.addMentionTask(task)) return;
      await tasks.enqueue(RUN, {}, caller, { id: task.id, priority: "interactive" });
      await announce(task, taskContext);
    });
  }

  async function load(workspace: string, id: string) {
    const task = await repository.mentionTask(workspace, id);
    if (!task) throw new WorkspaceError("not_found", "The mention task is missing.");
    return task;
  }

  async function bindRemote(task: StoredMentionTask, remoteId: string | undefined) {
    // Automation's transaction serializes claims across workers. A late response can bind an id after cancellation.
    return repository.atomically(async store => {
      const current = await store.mentionTask(task.workspace, task.id);
      if (!current || current.connector !== task.connector || current.author !== task.author || current.remoteContext !== task.remoteContext) {
        throw new WorkspaceError("conflict", "The mention that sent this message has changed.");
      }
      if (remoteId && current.remoteId === remoteId && current.remoteBound) return current;
      if ((current.remoteId && current.remoteId !== remoteId) || (remoteId && await store.otherMentionOwnsRemote(task.workspace, task.connector, remoteId, task.id))) {
        throw new WorkspaceError("conflict", remoteMentionConflict);
      }
      // A synchronous Message has no remote task to cancel, even if cancellation arrived while it was in flight.
      const bound: StoredMentionTask = { ...current, remoteId, remoteBound: remoteId ? true : undefined, sequence: current.sequence + 1,
        ...(!remoteId && { remoteContext: undefined, cancelPending: false, ...(current.cancelPending && { reason: undefined }) }) };
      if (!await store.updateMentionTask(bound, current.sequence)) throw new RetryLater("The mention changed during delivery.", 0);
      return bound;
    });
  }

  async function cancelRemote(task: StoredMentionTask, context: ExecutionContext) {
    if (!task.cancelPending || !task.grant) return;
    const grant = task.grant;
    if (task.remoteId && !task.remoteBound) task = await bindRemote(task, task.remoteId);
    if (!task.remoteId) {
      const result = await dispatch.rpc(task, context, grant, { method: "find", contextId: task.id });
      if (!result.task) throw new WorkspaceError("unavailable", "The agent did not return the task to cancel.");
      task = await bindRemote(task, result.task);
      if (task.cancelPending && result.state === "canceled") { await save(task, { cancelPending: false, reason: undefined }, context); return; }
    }
    if (!task.cancelPending) return;
    const result = await dispatch.rpc(task, context, grant, { method: "cancel", remote: task.remoteId! });
    if (result.state !== "canceled") throw new WorkspaceError("unavailable", unconfirmedCancellation);
    await save(task, { cancelPending: false, reason: undefined }, context);
  }

  // Identity consults both stores before issuing or accepting a credential, even before a cancellation event is delivered.
  async function record(workspace: string, id: string, purpose?: "consent") {
    const task = await repository.mentionTask(workspace, id);
    if (!task || endedMention(task) || task.answer !== undefined) return;
    if (!task.grant && now() >= task.grantExpiresAt) return;
    if (purpose !== "consent" && (!task.grant || (task.state !== "running" && task.waitReason !== "input"))) return;
    if (await timeLeft(task) <= 0) return;
    if (task.grant) {
      const connector = await repository.connector(workspace, task.connector);
      if (connector?.kind !== "agent" || connector.address !== task.endpoint) return;
    }
    if (await hasRemoteConflict(repository, task)) return;
    const queued = await tasks.get(id);
    // Only Identity's initial grant lookup may see a record before its bounded queue entry is committed.
    if (!queued) return purpose === "consent" && admitting.getStore() === id ? task : undefined;
    if (queued.workspace === workspace && queued.kind === RUN && queued.actor.id === task.author
      && !queued.cancelRequested && ["queued", "running", "waiting", "retrying"].includes(queued.state)) return task;
  }

  async function finishAnswer(task: StoredMentionTask, answer: string, context: ExecutionContext) {
    // Keep the result before the first post, so a restarted delivery never asks the agent to produce it again.
    if (task.answer === undefined) task = await save(task, { state: "running", answer, reply: undefined }, context);
    const reads = await taskReads(task, deps.audit);
    if (!task.reads) task = await save(task, { reads }, context);
    // Posting in the thread is a step of its own that checks the thread's audience (CHAT-103): Chat posts only where
    // every member is within the reply item's audience and may open what the answer was made from.
    const files = shareableFiles(task, reads);
    let kept: { kept: AnswerKept; reason?: string } | undefined = files ? undefined : { kept: "files" };
    for (let start = 0; files && !kept && start < answer.length;) {
      let end = Math.min(answer.length, start + 4096);
      if (end < answer.length && /[\uD800-\uDBFF]/u.test(answer[end - 1])) end--;
      const text = answer.slice(start, end);
      try {
        if (text.trim()) await posts().post({ ...postTarget(task), text, id: task.id + "-answer-" + start, files,
          ...(task.replyAudience !== undefined && { audience: task.replyAudience }) });
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        const detail = error.toBody().detail;
        if (typeof detail !== "object" || detail.reason !== outsideAudience) throw error;
        kept = { kept: detail.kept === "audience" ? "audience" : "files", reason: error.message };
      }
      start = end;
    }
    // Kept back, the answer goes to its author alone: in the task's page, and told to them; the thread says why.
    await save(task, { state: "completed", answer, reply: undefined, ...(kept && { kept: kept.kept, ...(kept.reason && { reason: kept.reason }) }) }, context);
    if (kept) await tellAuthor(task, context);
  }

  async function tellAuthor(task: StoredMentionTask, context: ExecutionContext) {
    const app = (await repository.connector(task.workspace, task.connector))?.name ?? task.connector;
    await deps.notifications?.notify(context, {
      recipients: [task.author], includeActor: true, app: "chat", category: "message", key: "automation.mentiontask.kept:" + task.id,
      title: { id: "automation.notify.answerKept", params: { app } }, body: { id: "automation.notify.answerKeptBody" },
      link: "/#/chat/" + encodeURIComponent(task.conversation) + "/task/" + encodeURIComponent(task.id), resource: { type: "automation.mentiontask", id: task.id },
    });
  }

  async function perform(run: TaskRun) {
    const { context, signal } = run;
    let task = await load(context.workspace, run.task.id);
    const messageId = task.reply ? task.replyMessageId ?? task.id + "-" + task.sequence : task.id;
    if (endedMention(task)) {
      if (task.state === "failed") throw new WorkspaceError("precondition_failed", task.reason ?? "The mention task failed.");
      if (task.state === "cancelled") {
        await tasks.cancel(task.id);
        throw new WorkspaceError("conflict", "The mention task was cancelled.");
      }
      return;
    }
    const retry = (reason: string, remaining: number) => new RetryLater(reason, Math.max(0, Math.min(backoff(run.task.attempts), remaining)));
    const project = () => posts().setState({ ...postTarget(task), state: task.state, sequence: task.sequence, ...(task.kept && { kept: task.kept }) });
    const active = async () => {
      signal.throwIfAborted();
      const queued = await tasks.get(task.id);
      if (queued?.state === "cancelled" || queued?.cancelRequested) throw new WorkspaceError("conflict", "Cancellation requested.");
    };
    try {
      await active();
      posts();
      const live = await deps.mentionable.get(task.workspace, task.author, "chat", task.connector);
      if (!live || context.role === "guest") throw new WorkspaceError("forbidden", "The connector is no longer admitted for this requester.");
      const source = await mentionMessage(registry, task, context);
      if (source.removed || source.unavailable || task.answer === undefined && !readableFiles(task, source)) {
        throw new WorkspaceError("forbidden", "The requester can no longer read the message or a named file.");
      }
      if (source.edited || source.sender.kind !== "person" || source.sender.id !== task.author || (source.thread ?? source.id) !== task.thread) {
        throw new WorkspaceError("precondition_failed", "The source mention has changed.");
      }
      const connector = await repository.connector(task.workspace, task.connector);
      if (!connector) throw new WorkspaceError("not_found", "The mentioned connector is gone.");
      if (task.remoteId && !task.remoteBound) task = await bindRemote(task, task.remoteId);
      if (task.answer !== undefined) {
        await finishAnswer(task, task.answer, context);
        return;
      }
      if (live.kind === "mcp") {
        const runs = deps.runs();
        if (!runs) throw new WorkspaceError("not_configured", "The Workspace Agent is not installed.");
        await project();
        const report = async (update: AgentRunUpdate) => {
          await active();
          if (update.state === "completed") {
            const reads = update.read ? { resources: [...update.read] } : { resources: [], incomplete: true as const };
            task = await save(task, { state: "running", answer: update.answer, reads }, context);
            await finishAnswer(task, update.answer, context);
            return;
          }
          if (update.state === "waiting_for_input") {
            if (task.askId !== update.ask || task.question !== update.question) {
              task = await save(task, { state: update.state, waitReason: "input", question: update.question, askId: update.ask }, context);
            }
          }
          else if (update.state === "failed") throw new WorkspaceError("precondition_failed", update.reason);
          else if (update.state === "cancelled") { await tasks.cancel(task.id); throw new WorkspaceError("conflict", "The Workspace Agent cancelled the run."); }
          else if (task.state !== update.state) task = await save(task, { state: update.state }, context);
        };
        const allowed = new Set(connector.operations.filter(operation => operation.state === "allowed").map(operation => operation.name));
        const stopped = await runs.start({ task: task.id, prompt: source.text, connector: task.connector,
          operations: (task.operations ?? []).filter(name => allowed.has(name)) }, context, report, signal);
        if (stopped?.reason === "no_model") throw new WorkspaceError("not_configured", "No model is configured for the Workspace Agent.");
        const current = await load(task.workspace, task.id);
        if (!endedMention(current)) {
          // A question or a run owned by another worker releases this slot. Redelivery follows the same task.
          throw new RetryLater(current.askId ? "Waiting for the author's approval." : "Waiting for the Workspace Agent.", 1000);
        }
        return;
      }

      if (!task.grant && now() >= task.grantExpiresAt) {
        await save(task, { state: "cancelled", reason: "The time to grant access to this app expired." }, context);
        await tasks.cancel(task.id);
        throw new WorkspaceError("conflict", "The grant request expired.");
      }
      const limit = await dispatch.timeoutMs(connector);
      if (task.dispatchStartedAt !== undefined && task.deadline !== undefined && task.dispatchStartedAt + limit < task.deadline) {
        task = await save(task, { deadline: task.dispatchStartedAt + limit }, context);
      }
      if (await timeLeft(task) <= 0) throw outOfTime(task);
      // A task created without sufficient access always publishes the first consent request before picking up a grant.
      if (!task.grant && task.waitReason !== "grant") {
        task = await save(task, { state: "waiting_for_input", waitReason: "grant", grantUrl: await dispatch.consentUrl(task) }, context);
        throw retry("Waiting for the author to grant this app access.", task.grantExpiresAt - now());
      }
      const grant = await dispatch.grant(task, context, task.grant);
      if (!grant) {
        if (task.grant) throw new WorkspaceError("forbidden", "The grant for this task is no longer in effect.");
        throw retry("Waiting for the author to grant this app access.", task.grantExpiresAt - now());
      }
      if (task.grant && (grant.id !== task.grant || connector.address !== task.endpoint)) throw new WorkspaceError("forbidden", "The approved grant or connector address changed.");
      if (task.dispatchStartedAt === undefined) {
        const started = now();
        task = await save(task, { state: "running", grant: grant.id, endpoint: connector.address, replyAudience: grant.replyAudience,
          dispatchStartedAt: started, deadline: started + limit, reach: { ...task.reach, items: grant.items } }, context);
      }
      const remaining = await timeLeft(task);
      if (remaining <= 0) throw outOfTime(task);
      if (task.waitReason === "input" && !task.reply) throw retry("Waiting for the author's answer.", remaining);
      // Chat checks current membership, root history and encryption even on a replay of this sequence.
      await project();
      await active();
      if (!task.remoteId && !task.remoteContext) task = await save(task, { remoteContext: task.id }, context);
      const request = !task.remoteId || task.reply ? { method: "send" as const, messageId,
        text: task.reply ?? source.text, remote: task.remoteId, contextId: task.remoteContext, timeoutMs: remaining }
        : { method: "get" as const, remote: task.remoteId, timeoutMs: remaining };
      const result = await dispatch.rpc(task, context, grant.id, request, signal);
      if (!task.remoteId) {
        task = await bindRemote(task, result.task);
        if (endedMention(task)) {
          if (task.state === "cancelled") await cancelRemote(task, context);
          return;
        }
      }
      await active();
      // A continuation is acknowledged only by the write that keeps its resulting state or answer.
      if (result.state === "completed") {
        task = await save(task, { state: "running", answer: result.text, reply: undefined }, context);
        return await finishAnswer(task, result.text, context);
      }
      if (result.state === "failed" || result.state === "rejected") {
        const reason = "The outside agent " + result.state + " the task.";
        task = await save(task, { state: "failed", reason, reply: undefined }, context);
        throw new WorkspaceError("precondition_failed", reason);
      }
      if (result.state === "canceled") {
        task = await save(task, { state: "cancelled", reply: undefined }, context);
        await tasks.cancel(task.id);
        throw new WorkspaceError("conflict", "The outside agent cancelled the task.");
      }
      if (result.state === "input-required" || result.state === "auth-required") {
        task = await save(task, { state: "waiting_for_input", waitReason: "input", question: result.text, reply: undefined }, context);
      } else if (task.state !== "running" || task.reply) task = await save(task, { state: "running", reply: undefined }, context);
      // Use the same one-second initial poll as the existing A2A flow step, independent of attempts spent waiting for consent.
      throw new RetryLater("Waiting for the outside agent.", Math.max(0, Math.min(1000, await timeLeft(task))));
    } catch (error) {
      if (error instanceof RetryLater || signal.aborted || endedMention(task)) throw error;
      const queued = await tasks.get(task.id);
      if (queued?.state === "cancelled" || queued?.cancelRequested) throw error;
      if (error instanceof WorkspaceError && error.code === "unavailable" && task.deadline && await timeLeft(task) > 0) throw retry(error.message, await timeLeft(task));
      const reason = refusalReason(error);
      await save(task, { state: "failed", reason, ...(error instanceof WorkspaceError && error.code === "forbidden" && { refused: true }) }, context);
      throw new WorkspaceError("precondition_failed", reason);
    }
  }

  tasks.define({ kind: RUN, queue: "automation", maxAttempts: 2_147_483_647,
    description: "Follow the task of a Chat mention as the member who posted it.", run: (_input, run) => perform(run) });

  events.subscribe({ name: "automation.mentionStates", types: [mentionChanged.type],
    async handle(event) {
      const { id, state, sequence } = event.data as Pick<StoredMentionTask, "id" | "state" | "sequence">;
      const task = await load(event.workspace, id);
      // The stored task says why an answer was kept back; the event carries the state and its sequence.
      await posts().setState({ ...postTarget(task), state, sequence, ...(state === "completed" && task.kept && { kept: task.kept }) });
    } });
  events.subscribe({ name: "automation.mentionEnd", types: ["workspace.task.failed", "workspace.task.cancelled", "workspace.task.completed"],
    wants: async event => (event.data as { kind: string }).kind === RUN,
    async handle(event) {
      const { id, error } = event.data as { id: string; error?: { message: string } };
      let task = await load(event.workspace, id);
      await dispatch.end(task.workspace, id);
      const cancelled = event.type === "workspace.task.cancelled";
      const context: ExecutionContext = { workspace: task.workspace, actor: { id: task.author, name: task.author, kind: "person" },
        scopes: ["read", "write"], channel: "automation", requestId: event.id, taskId: id };
      if (!endedMention(task)) {
        // The event carries a summary. A queue admission refusal keeps the deciding rule in the stored error.
        const failure = !cancelled && (await tasks.get(id))?.error;
        const cancelPending = cancelled && Boolean(task.remoteId || task.remoteContext);
        const reason = cancelPending ? unconfirmedCancellation : failure ? reasonWithRule(failure) : error?.message;
        task = await save(task, { state: cancelled ? "cancelled" : "failed", reason, ...(failure && failure.code === "forbidden" && { refused: true }),
          cancelPending }, context);
      }
      if (!task.reads) task = await save(task, { reads: await taskReads(task, deps.audit) }, context);
      if (cancelled && task.operations) {
        const runs = deps.runs();
        if (!runs) throw new WorkspaceError("not_configured", "The Workspace Agent is not installed.");
        // An already-aborted start only stops the bound task. It needs no copy of a possibly deleted prompt.
        await runs.start({ task: id, connector: task.connector, operations: task.operations, prompt: "" }, context,
          async () => {}, AbortSignal.abort(new Error("cancelled")));
      }
      await cancelRemote(task, context);
    } });

  return { start, record, capabilities: mentionViews(repository, registry, deps.audit, async (task, input, context) => {
    if ("ask" in input) {
      const runs = deps.runs();
      if (!runs?.answer) throw new WorkspaceError("not_configured", "The Workspace Agent is not installed.");
      await runs.answer({ task: task.id, ask: input.ask, allow: input.allow }, context);
      try { await save(task, { state: "running" }, context); }
      catch (error) {
        // A concurrent delivery already observed the next question or outcome of this accepted decision.
        if (!(error instanceof RetryLater)) throw error;
      }
      return;
    }
    try { await save(task, { reply: input.answer, replyMessageId: randomUUID() }, context); }
    catch (error) {
      if (error instanceof RetryLater) throw new WorkspaceError("conflict", "The question changed. Read the task before answering again.");
      throw error;
    }
  }, deps.requests ? async (askId, context) => { await deps.requests!.get(context, askId).catch(() => undefined); } : undefined) };
}

function refusalReason(error: unknown) {
  return error instanceof WorkspaceError ? reasonWithRule(error.toBody()) : "The mention task could not be completed.";
}

function reasonWithRule({ message, detail }: Pick<ReturnType<WorkspaceError["toBody"]>, "message" | "detail">) {
  return detail && typeof detail === "object" && detail.rule ? message + " (" + detail.rule + ", " + detail.level + ")" : message;
}
