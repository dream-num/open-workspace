import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { PersonalTodoAgent } from "@open-workspace/server-core/agent-runs";
import { agentCall } from "@open-workspace/server-core/agents";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { contentDigest } from "@open-workspace/server-core/requests";
import type { TaskRun, Tasks } from "@open-workspace/server-core/tasks";
import { TODO, todoEvents, type TodoView } from "./definitions.ts";
import type { TodoAgentWork, TodoRecord, TodoRepository, TodoStore } from "./repository.ts";

export type DelegateInput = { item: string; expectedVersion: number; instruction?: string };
export type ReviewInput = { item: string; expectedVersion: number; decision: "revise" | "accept"; feedback?: string };
const draftKind = "todos.agent.draft";
const unavailable = () => new WorkspaceError("not_configured", "Your personal agent and editable documents must be available to prepare a draft.");
const human = (context: ExecutionContext) => context.actor.kind === "person" && !agentCall(context) && !context.taskId && context.channel !== "automation" && context.channel !== "mcp";

export function requireAccepted(context: ExecutionContext, record: TodoRecord) {
  if (!record.agentWork) return;
  if (!human(context) || record.owner !== context.actor.id || record.agentWork.person !== context.actor.id)
    throw new WorkspaceError("forbidden", "Only the owner can mark their agent's work complete.");
  if (record.agentWork.state !== "accepted") throw new WorkspaceError("conflict", "Review and accept the draft before marking this task complete.");
}

export function todoAgentWork(options: {
  repository: TodoRepository; events: Events; tasks?: Tasks; registry?: CapabilityRegistry; memberships?: Memberships; notifications?: Notifications;
  agent: () => PersonalTodoAgent | undefined; enabled: (workspace: string) => Promise<boolean>; now: () => number;
}) {
  const { repository, tasks, registry } = options;
  const installed = () => Boolean(tasks && options.agent() && registry?.definitions().some(cap => cap.id === "office.document.create"));
  // The worker may be stopped or refused by policy before its handler ever runs. Its durable task owns those states.
  async function progress(work: TodoAgentWork) {
    if (work.state !== "queued" && work.state !== "working") return { state: work.state };
    const job = await tasks?.get(work.attempt);
    if (job?.state === "failed" || job?.state === "cancelled") return { state: "failed" as const, error: job.error?.message ?? "The draft was stopped." };
    const detail = job?.error?.detail;
    const request = detail && typeof detail === "object" ? detail.request : undefined;
    if (job?.state === "waiting" && request && typeof request === "object" && !Array.isArray(request) && typeof request.id === "string")
      return { state: work.state, request: request.id };
    return { state: work.state };
  }
  // Resolve the installed capability catalogue once for the entire list. File access stays per task.
  function viewsFor(context: ExecutionContext) {
    const available = human(context) && installed();
    return (record: TodoRecord) => view(context, record, available);
  }
  async function view(context: ExecutionContext, record: TodoRecord, available: boolean): Promise<Pick<TodoView, "canDelegate" | "agentWork">> {
    if (record.owner !== context.actor.id || !human(context)) return {};
    const work = record.agentWork;
    if (!work || work.person !== context.actor.id) return record.state === "open" && available ? { canDelegate: true } : {};
    const { run, file } = work;
    const { state, error, request } = await progress(work);
    const readable = file && registry && !(await registry.check("office.doc.read", { id: file }, context)).refusal;
    const accepted = readable && state === "accepted" && work.acceptedDigest
      ? { acceptedDigest: work.acceptedDigest, acceptedLink: `/d/${encodeURIComponent(file)}?review=${work.acceptedDigest}` } : {};
    return { ...(record.state === "open" && state === "failed" && available && { canDelegate: true }),
      agentWork: { state, ...(run && { run }), ...(readable && { file }), ...accepted, ...(error && { error }), ...(request && { request }) } };
  }
  async function save(store: TodoStore, context: ExecutionContext, todo: TodoRecord, work: TodoAgentWork) {
    const next = { ...todo, agentWork: work, version: todo.version + 1, updatedAt: options.now() };
    await store.putTodo(next);
    await options.events.publish(context, todoEvents.changed.type, { item: todo.id, list: todo.list, fields: ["agentWork"] }, { subject: todo.id });
    return next;
  }
  const stale = () => new WorkspaceError("conflict", "The task or draft changed. Read the current task before deciding.");
  async function decide(context: ExecutionContext, input: DelegateInput | ReviewInput) {
    if (!human(context)) throw new WorkspaceError("forbidden", "Only the employee can hand off and review their own task.");
    const decision = "decision" in input ? input.decision : "delegate";
    const feedback = "feedback" in input ? input.feedback?.trim() : undefined;
    const instruction = "instruction" in input ? input.instruction?.trim() : undefined;
    const requestText = (decision === "delegate" ? instruction : decision === "revise" ? feedback : undefined) || undefined;
    if (decision === "revise" && !feedback) throw new WorkspaceError("invalid_input", "Tell your agent what to change in the draft.");
    if (!installed() || !registry || !tasks) throw unavailable();
    // Read access at the time of the employee's decision. The transaction below binds it to this very delivery.
    const current = await repository.todo(context.workspace, input.item);
    const priorWork = current?.owner === context.actor.id ? current.agentWork : undefined;
    const prior = priorWork && await progress(priorWork);
    const reviewedFile = decision !== "delegate" && priorWork?.state === "in_review" ? priorWork.file : undefined;
    const reviewedText = reviewedFile ? await registry.execute("office.doc.read", { id: reviewedFile }, context) : undefined;
    return repository.atomically(async store => {
      const record = await store.todo(context.workspace, input.item);
      if (!record || record.owner !== context.actor.id) throw new WorkspaceError("not_found", "There is no such to-do in your own list.");
      const previous = record.agentWork;
      if (previous?.requestVersion === input.expectedVersion && previous.decision === decision &&
        (decision === "accept" || previous.requestText === requestText)) return record;
      if (record.state !== "open") throw new WorkspaceError("conflict", "Confirm the to-do before giving it to your agent.");
      if (record.version !== input.expectedVersion) throw stale();
      if (decision === "delegate" ? previous && (previous.attempt !== priorWork?.attempt || prior?.state !== "failed")
        : !reviewedFile || previous?.state !== "in_review" || previous.file !== reviewedFile) throw stale();
      if (decision === "accept" && previous) {
        if (typeof reviewedText !== "string") throw stale();
        return save(store, context, record, { ...previous, state: "accepted", decision, requestVersion: record.version, acceptedDigest: contentDigest(reviewedText) });
      }
      const attempt = randomUUID();
      const work: TodoAgentWork = {
        person: record.owner, attempt, decision, requestVersion: record.version, state: "queued",
        ...(requestText && { requestText }),
        ...(previous?.instruction && { instruction: previous.instruction }), ...(instruction && { instruction }),
        ...(previous?.feedback && { feedback: previous.feedback }), ...(feedback && { feedback }), ...(previous?.file && { file: previous.file }),
      };
      const saved = await save(store, context, record, work);
      await tasks.enqueue(draftKind, { item: record.id }, context, { id: attempt, priority: "interactive" });
      return saved;
    });
  }

  async function draft({ item }: { item: string }, execution: TaskRun) {
    const { context, signal, task } = execution;
    const active = (todo: TodoRecord | undefined): todo is TodoRecord & { agentWork: TodoAgentWork } =>
      Boolean(todo?.state === "open" && todo.owner === context.actor.id && todo.agentWork?.person === todo.owner && todo.agentWork.attempt === task.id &&
        (todo.agentWork.state === "queued" || todo.agentWork.state === "working"));
    const change = (update: (store: TodoStore, todo: TodoRecord & { agentWork: TodoAgentWork }) => Promise<void>) =>
      repository.atomically(async store => {
        const current = await store.todo(context.workspace, item);
        if (!active(current)) return false;
        await update(store, current);
        return true;
      });
    async function check() {
      signal.throwIfAborted();
      if (!await options.enabled(context.workspace)) throw new WorkspaceError("not_enabled", "Tasks is turned off.");
      if (options.memberships && !(await options.memberships.people(context.workspace, [context.actor.id])).length)
        throw new WorkspaceError("forbidden", "The owner is no longer a member of this workspace.");
      const todo = await repository.todo(context.workspace, item);
      if (!active(todo)) throw stale();
      return todo;
    }
    const initial = await repository.todo(context.workspace, item);
    if (!active(initial)) return;
    const todo = await check();
    const agent = options.agent();
    if (!agent || !registry) throw unavailable();
    const author = await agent.author(context, item);
    const personal = author.actor.agent;
    if (!personal) throw unavailable();
    // Keep the generated text in the queue's private checkpoint. A restart reuses the Office write receipt.
    let document = execution.checkpoint as { run: string; name: string; text: string } | undefined;
    if (!document) {
      const { instruction, feedback, file } = todo.agentWork;
      const previous = file ? String(await registry.execute("office.doc.read", { id: file }, author)).slice(0, 64000) : undefined;
      const result = await agent.draft(context, { item, title: todo.title, ...(todo.notes && { notes: todo.notes }), ...(todo.due && { due: todo.due.date }),
        ...(instruction && { instruction }), ...(feedback && { feedback }), ...(previous && { previous }) }, signal, async run => {
        await check();
        if (!await change(async (store, current) => { await save(store, author, current, { ...current.agentWork, run, state: "working" }); })) throw stale();
      });
      document = { ...result, name: todo.title };
      await execution.saveCheckpoint(document);
    }
    await check();
    const file = await registry.execute("office.document.create", { name: document.name, kind: "smartdoc", text: document.text },
      { ...author, idempotencyKey: `todo-draft:${task.id}` }, signal) as { id: string };
    if (!file.id) throw new WorkspaceError("unavailable", "The document could not be created.");
    await check();
    await agent.delivered(context, { item, attempt: task.id, run: document.run, file: file.id, title: document.name });
    await change(async (store, current) => {
      await save(store, author, current, { ...current.agentWork, state: "in_review", run: document.run, file: file.id });
      await options.notifications?.notify(context, {
        recipients: [current.owner], app: "todos", category: "assignment", key: `todos:${item}:draft:${task.id}`, resource: { type: TODO, id: item },
        link: `/#/calendar/tasks/item/${item}`, title: { id: "todos.notify.draft", params: { agent: personal.name, title: current.title } },
      });
    });
  }
  return { viewsFor, decide, define() {
    tasks?.defineQueue({ name: "todos.agent", concurrency: 2, timeoutMs: 240_000, maxWaiting: 1000, maxWaitingPerOrganization: 100, organizationShare: 1 });
    tasks?.define({ kind: draftKind, queue: "todos.agent", description: "Prepares a private editable draft for the owner of a confirmed to-do.", run: draft });
  } };
}
