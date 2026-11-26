import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { chatTaskStates } from "@open-workspace/core/mention-task";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ChatPosts } from "@open-workspace/server-core/chat-posts";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import type { MentionTaskStart } from "@open-workspace/server-core/mention-tasks";
import { backoff, RetryLater, type Tasks, type TaskRun } from "@open-workspace/server-core/tasks";
import { mentionReach, type startMentionDispatch, type TaskCredentials } from "./mention-dispatch.ts";
import { canPostAnswer, endedMention, filesRead, mentionMessage, mentionViews, readableFiles } from "./mention-view.ts";
import type { AutomationRepository, StoredMentionTask } from "./repository.ts";

const RUN = "automation.mentiontask.run";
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
  credentials?: TaskCredentials;
  memberships?: Memberships;
  audit?: AuditRepository;
  dispatch: ReturnType<typeof startMentionDispatch>;
  now(): number;
  grantDays(workspace: string): Promise<number>;
}

const postTarget = (task: StoredMentionTask) => ({
  workspace: task.workspace, conversation: task.conversation, thread: task.thread, connector: task.connector, requester: task.author, task: task.id,
});

export function startMentionTasks(deps: Dependencies) {
  const { repository, tasks, events, registry, dispatch, credentials, now } = deps;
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

  async function save(previous: StoredMentionTask, fields: Partial<StoredMentionTask>, context: ExecutionContext) {
    const next = { ...previous, ...fields, sequence: previous.sequence + 1 } as StoredMentionTask;
    if (next.state !== "waiting_for_input") { delete next.waitReason; delete next.question; delete next.grantUrl; }
    if (next.waitReason !== "input") delete next.askId;
    await repository.atomically(async store => {
      if (!await store.updateMentionTask(next, previous.sequence)) throw new RetryLater("The task changed while this attempt was running.", 0);
      if (next.state !== previous.state || next.question !== previous.question || next.askId !== previous.askId || next.waitReason !== previous.waitReason) await announce(next, context);
    });
    return next;
  }

  async function start(input: MentionTaskStart) {
    const { workspace, requester, message, connector, conversation, thread } = input;
    if (await repository.mentionTaskFor(workspace, message, connector)) return;
    const context = await author(workspace, requester);
    const admitted = await deps.mentionable.get(workspace, requester, "chat", connector);
    if (!admitted) throw new WorkspaceError("forbidden", "The connector is not admitted in Chat for this author.");
    const source = deps.posts() && await mentionMessage(registry, input, context);
    if (source && (source.sender.kind !== "person" || source.sender.id !== requester || (source.thread ?? source.id) !== thread || source.removed)) return;
    const files = [...new Set(source?.files.map(file => file.id) ?? [])];
    const createdAt = now();
    const operations = admitted.kind === "mcp" ? (await repository.connector(workspace, connector))?.operations
      .filter(operation => operation.state === "allowed").map(operation => operation.name) : undefined;
    const task: StoredMentionTask = { id: randomUUID(), workspace, conversation, thread, message, author: requester, connector, files,
      reach: mentionReach(workspace, thread, files), operations, state: "queued", sequence: 0, createdAt, grantExpiresAt: createdAt + await deps.grantDays(workspace) * 86_400_000 };
    await repository.atomically(async store => {
      if (!await store.addMentionTask(task)) return;
      await tasks.enqueue(RUN, {}, context, { id: task.id, priority: "interactive" });
      await announce(task, context);
    });
  }

  async function load(workspace: string, id: string) {
    const task = await repository.mentionTask(workspace, id);
    if (!task) throw new WorkspaceError("not_found", "The mention task is missing.");
    return task;
  }

  // Identity consults both stores before issuing or accepting a credential, even before a cancellation event is delivered.
  credentials?.registerTasks(async (workspace, id) => {
    const task = await repository.mentionTask(workspace, id);
    if (!task?.grant || (task.state !== "running" && task.waitReason !== "input") || task.answer !== undefined) return;
    if (task.deadline !== undefined && now() >= task.deadline) return;
    const queued = await tasks.get(id);
    if (queued && !queued.cancelRequested && ["queued", "running", "waiting", "retrying"].includes(queued.state)) return task;
  });

  async function finishAnswer(task: StoredMentionTask, answer: string, context: ExecutionContext) {
    // Keep the result before the first post, so a restarted delivery never asks the agent to produce it again.
    if (task.answer === undefined) task = await save(task, { state: "running", answer, reply: undefined }, context);
    // Chunk at Chat's message limit without separating a UTF-16 surrogate pair. Each post has a stable Matrix transaction.
    for (let start = 0; start < answer.length;) {
      if (!await canPostAnswer(registry, task, context)) {
        await posts().post({ ...postTarget(task), text: "The answer is available in the task view.", id: task.id + "-notice" });
        break;
      }
      let end = Math.min(answer.length, start + 4096);
      if (end < answer.length && /[\uD800-\uDBFF]/u.test(answer[end - 1])) end--;
      const text = answer.slice(start, end);
      if (text.trim()) await posts().post({ ...postTarget(task), text, id: task.id + "-answer-" + start });
      start = end;
    }
    await save(task, { state: "completed", answer, reply: undefined }, context);
  }

  async function perform(run: TaskRun) {
    const { context, signal } = run;
    let task = await load(context.workspace, run.task.id);
    if (endedMention(task)) {
      if (task.state === "failed") throw new WorkspaceError("precondition_failed", task.reason ?? "The mention task failed.");
      if (task.state === "cancelled") {
        await tasks.cancel(task.id);
        throw new WorkspaceError("conflict", "The mention task was cancelled.");
      }
      return;
    }
    const retry = (reason: string, remaining: number) => new RetryLater(reason, Math.max(0, Math.min(backoff(run.task.attempts), remaining)));
    const project = () => posts().setState({ ...postTarget(task), state: task.state, sequence: task.sequence });
    const active = async () => {
      signal.throwIfAborted();
      if ((await tasks.get(task.id))?.cancelRequested) throw new WorkspaceError("conflict", "Cancellation requested.");
    };
    try {
      await active();
      posts();
      const live = await deps.mentionable.get(task.workspace, task.author, "chat", task.connector);
      if (!live || context.role === "guest") throw new WorkspaceError("forbidden", "The connector is no longer admitted for this requester.");
      const source = await mentionMessage(registry, task, context);
      if (!readableFiles(task, source)) throw new WorkspaceError("forbidden", "The requester can no longer read the message or a named file.");
      if (source.edited || source.sender.kind !== "person" || source.sender.id !== task.author || (source.thread ?? source.id) !== task.thread) {
        throw new WorkspaceError("precondition_failed", "The source mention has changed.");
      }
      const connector = await repository.connector(task.workspace, task.connector);
      if (!connector) throw new WorkspaceError("not_found", "The mentioned connector is gone.");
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
          if (update.state === "completed") { await finishAnswer(task, update.answer, context); return; }
          if (update.state === "waiting_for_input") task = await save(task, { state: update.state, waitReason: "input", question: update.question, askId: update.ask }, context);
          else if (update.state === "failed") throw new WorkspaceError("precondition_failed", update.reason);
          else if (update.state === "cancelled") { await tasks.cancel(task.id); throw new WorkspaceError("conflict", "The Workspace Agent cancelled the run."); }
          else if (task.state !== update.state) task = await save(task, { state: update.state }, context);
        };
        const allowed = new Set(connector.operations.filter(operation => operation.state === "allowed").map(operation => operation.name));
        const stopped = await runs.start({ task: task.id, prompt: source.text, connector: task.connector,
          operations: (task.operations ?? []).filter(name => allowed.has(name)) }, context, report, signal);
        if (stopped?.reason === "no_model") throw new WorkspaceError("not_configured", "No model is configured for the Workspace Agent.");
        if (!endedMention(await load(task.workspace, task.id))) throw new WorkspaceError("unavailable", "The Workspace Agent did not return a final state.");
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
      if (task.deadline !== undefined && now() >= task.deadline) throw new WorkspaceError("precondition_failed", "The outside agent exceeded the connector's time limit.");
      const grant = await dispatch.grant(task, context, task.grant);
      if (!grant) {
        if (task.grant) throw new WorkspaceError("forbidden", "The grant for this task is no longer in effect.");
        if (task.waitReason !== "grant") task = await save(task, { state: "waiting_for_input", waitReason: "grant", grantUrl: await dispatch.consentUrl(task) }, context);
        throw retry("Waiting for the author to grant this app access.", task.grantExpiresAt - now());
      }
      if (task.grant && (grant.id !== task.grant || connector.address !== task.endpoint)) throw new WorkspaceError("forbidden", "The approved grant or connector address changed.");
      if (!task.grant) {
        const started = now();
        task = await save(task, { state: "running", grant: grant.id, endpoint: connector.address,
          dispatchStartedAt: started, deadline: started + limit, reach: { ...task.reach, items: grant.items } }, context);
      }
      const remaining = task.deadline! - now();
      if (remaining <= 0) throw new WorkspaceError("precondition_failed", "The outside agent exceeded the connector's time limit.");
      if (task.waitReason === "input" && !task.reply) throw retry("Waiting for the author's answer.", remaining);
      // Chat checks current membership, root history and encryption even on a replay of this sequence.
      await project();
      await active();
      const request = !task.remoteId || task.reply ? { method: "send" as const, messageId: task.reply ? task.id + "-" + task.sequence : task.id,
        text: task.reply ?? source.text, remote: task.remoteId, contextId: task.remoteContext, timeoutMs: remaining }
        : { method: "get" as const, remote: task.remoteId, timeoutMs: remaining };
      const result = await dispatch.rpc(task, context, grant.id, request, signal);
      if ((result.task && result.task !== task.remoteId) || (result.contextId && result.contextId !== task.remoteContext) || task.reply) {
        task = await save(task, { remoteId: result.task ?? task.remoteId, remoteContext: result.contextId ?? task.remoteContext, reply: undefined }, context);
      }
      await active();
      if (result.state === "completed") return await finishAnswer(task, result.text, context);
      if (result.state === "failed" || result.state === "rejected") throw new WorkspaceError("precondition_failed", "The outside agent " + result.state + " the task.");
      if (result.state === "canceled") {
        await save(task, { state: "cancelled" }, context);
        await tasks.cancel(task.id);
        throw new WorkspaceError("conflict", "The outside agent cancelled the task.");
      }
      if (result.state === "input-required" || result.state === "auth-required") {
        await save(task, { state: "waiting_for_input", waitReason: "input", question: result.text }, context);
      } else if (task.state !== "running") await save(task, { state: "running" }, context);
      // Use the same one-second initial poll as the existing A2A flow step, independent of attempts spent waiting for consent.
      throw new RetryLater("Waiting for the outside agent.", Math.max(0, Math.min(1000, task.deadline! - now())));
    } catch (error) {
      if (error instanceof RetryLater || signal.aborted || (await tasks.get(task.id))?.cancelRequested) throw error;
      if (error instanceof WorkspaceError && error.code === "unavailable" && task.deadline && now() < task.deadline) throw retry(error.message, task.deadline - now());
      const detail = error instanceof WorkspaceError && error.toBody().detail;
      const message = error instanceof WorkspaceError ? error.message : "The mention task could not be completed.";
      const reason = detail && typeof detail === "object" && detail.rule ? message + " (" + detail.rule + ", " + detail.level + ")" : message;
      await save(task, { state: "failed", reason }, context);
      throw new WorkspaceError("precondition_failed", reason);
    }
  }

  tasks.define({ kind: RUN, queue: "automation", maxAttempts: 2_147_483_647,
    description: "Follow the task of a Chat mention as the member who posted it.", run: (_input, run) => perform(run) });

  events.subscribe({ name: "automation.mentionStates", types: [mentionChanged.type],
    async handle(event) {
      const { id, state, sequence } = event.data as Pick<StoredMentionTask, "id" | "state" | "sequence">;
      const task = await load(event.workspace, id);
      await posts().setState({ ...postTarget(task), state, sequence });
    } });
  events.subscribe({ name: "automation.mentionEnd", types: ["workspace.task.failed", "workspace.task.cancelled", "workspace.task.completed"],
    wants: async event => (event.data as { kind: string }).kind === RUN,
    async handle(event) {
      const { id, error } = event.data as { id: string; error?: { message: string } };
      let task = await load(event.workspace, id);
      await credentials?.end(task.workspace, id);
      const cancelled = event.type === "workspace.task.cancelled";
      const context: ExecutionContext = { workspace: task.workspace, actor: { id: task.author, name: task.author, kind: "person" },
        scopes: ["read", "write"], channel: "automation", requestId: event.id, taskId: id };
      if (!endedMention(task)) {
        task = await save(task, { state: cancelled ? "cancelled" : "failed", reason: error?.message,
          cancelPending: cancelled && Boolean(task.remoteId) }, context);
      }
      if (!task.readFiles) task = await save(task, { readFiles: await filesRead(task, deps.audit) }, context);
      if (task.cancelPending && task.remoteId && task.grant) {
        await dispatch.rpc(task, context, task.grant, { method: "cancel", remote: task.remoteId });
        await save(task, { cancelPending: false }, context);
      }
    } });

  return { start, capabilities: mentionViews(repository, registry, deps.audit, async (task, reply, context) => {
    try { await save(task, { reply }, context); }
    catch (error) {
      if (error instanceof RetryLater) throw new WorkspaceError("conflict", "The question changed. Read the task before answering again.");
      throw error;
    }
  }, deps.runs) };
}
