import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { mentionTaskAnswerSchema, mentionTaskViewSchema, type MentionTaskAnswer, type MentionTaskView } from "@open-workspace/core/mention-task";
import type { ResourceRef } from "@open-workspace/core/resource";
import { agentCall } from "@open-workspace/server-core/agents";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { mentionGrantDetails } from "@open-workspace/server-core/task-credentials";
import { hasRemoteConflict, remoteMentionConflict, type AutomationRepository, type StoredMentionTask } from "./repository.ts";

type Source = Pick<StoredMentionTask, "conversation" | "message" | "thread">;

interface Message {
  id: string;
  thread?: string;
  sender: { id: string; kind: string };
  text: string;
  removed?: unknown;
  unavailable?: boolean;
  edited?: number;
  files: { id: string; state: string }[];
}

/**
 * The message that mentions the connector, read through its thread: `read` on `chat.thread` is what the author grants,
 * so a task the app carries on reads it within that item, and a reader within their own history (AGP-085, CHAT-004).
 */
export async function mentionMessage(registry: CapabilityRegistry, task: Source, context: ExecutionContext) {
  const root = task.message === task.thread;
  const page = await registry.execute("chat.message.list", { conversation: task.conversation, thread: task.thread,
    ...(!root && { around: task.message }), limit: 1 }, context) as { root?: Message; messages: Message[] };
  const found = root ? page.root : page.messages.find(message => message.id === task.message);
  if (!found) throw new WorkspaceError("not_found", "The message that mentioned the app is not there.");
  return found;
}

export const endedMention = (task: StoredMentionTask) => ["cancelled", "failed", "completed"].includes(task.state);

export function readableFiles(task: StoredMentionTask, message: Message) {
  const readable = new Set(message.files.filter(file => file.state === "ok").map(file => file.id));
  return !message.removed && !message.unavailable && task.files.every(id => readable.has(id));
}

type Reads = NonNullable<StoredMentionTask["reads"]>;

/**
 * Whether this reader may see the answer in the task's page: its author always, another reader where they may open
 * each file it was made from. Outside sources and an incomplete report keep it with its author. Posting it in the
 * thread is Chat's check of every member, at posting (`shareableFiles`, `CHAT_POSTS.post`).
 */
export async function canReadAnswer(registry: CapabilityRegistry, task: StoredMentionTask, reads: Reads, context: ExecutionContext) {
  const requester = isRequester(task, context);
  if (reads.incomplete && !requester) return false;
  // When a task credential could have read a file without leaving a receipt, its author still needs access.
  const files = new Set(reads.incomplete && task.grant ? task.files : []);
  for (const ref of reads.resources) {
    // The task's own thread is read by whoever sees the thread the answer goes to: it keeps nothing back (AGP-087).
    if (!ref.source && ref.type === "chat.thread" && ref.workspace === task.workspace && ref.id === task.thread) continue;
    if (!ref.source && ref.type === "drive.file" && ref.workspace === task.workspace) files.add(ref.id);
    else if (!requester) return false;
  }
  if (!files.size) return true;
  const check = await registry.execute("chat.file.check", { conversation: task.conversation, files: [...files] }, context) as {
    files: { file: { id: string; state: string }; cannotOpen: unknown[] }[];
  };
  return [...files].every(id => check.files.some(row => row.file.id === id && row.file.state === "ok"));
}

/**
 * The files a post of the answer in the thread must be readable from by every member, or nothing when it cannot be
 * posted there at all: what it was made from is not fully known, or comes from outside the workspace (CHAT-103).
 * Chat decides at posting whether every member may open them (`CHAT_POSTS.post`).
 */
export function shareableFiles(task: StoredMentionTask, reads: Reads): string[] | undefined {
  if (reads.incomplete) return;
  const files = new Set<string>();
  for (const ref of reads.resources) {
    if (!ref.source && ref.type === "chat.thread" && ref.workspace === task.workspace && ref.id === task.thread) continue;
    if (!ref.source && ref.type === "drive.file" && ref.workspace === task.workspace) files.add(ref.id);
    else return;
  }
  return [...files];
}

export async function taskReads(task: StoredMentionTask, audit?: AuditRepository): Promise<Reads> {
  let report = task.reads;
  if (!report) {
    if (task.operations || task.grant && !audit) return { resources: [], incomplete: true };
    if (!task.grant || !audit) return { resources: [] };
    report = await auditedReads(task, audit);
  }
  // Conservatively count any named file without a read row as possibly read, keeping the answer private (DESIGN.md#open).
  if (task.grant && !report.incomplete && task.files.some(id => !report.resources.some(ref =>
    ref.workspace === task.workspace && ref.type === "drive.file" && !ref.source && ref.id === id))) return { ...report, incomplete: true };
  return report;
}

async function auditedReads(task: StoredMentionTask, audit: AuditRepository): Promise<Reads> {
  const resources = new Map<string, ResourceRef>();
  const downloads = new Set<string>(), reads = new Set<string>();
  // Completed work without a sealed report may have outlived its audit receipts.
  let incomplete = task.state === "completed";
  let before: string | undefined;
  do {
    const page = await audit.list({ workspace: task.workspace, actor: task.author, outcome: "done", from: task.dispatchStartedAt ?? task.createdAt, limit: 100, before }).catch(() => undefined);
    if (!page) { incomplete = true; break; }
    for (const record of page) {
      const who = record.delegation;
      if (who?.task !== task.id || who.client !== task.connector || who.grant !== task.grant) continue;
      // The worker checks placement while dispatching. Those internal checks return no content to the agent.
      if (record.channel === "automation" && record.taskId === task.id) continue;
      let resource = record.operation?.resource;
      if (record.capability === "drive.file.read") {
        // Drive records the precise file in its download receipt for this same request.
        reads.add(record.requestId);
        continue;
      }
      if (record.capability === "drive.file.download" && resource) downloads.add(record.requestId);
      if (record.capability === "chat.message.list") resource ??= { workspace: task.workspace, type: "chat.thread", id: task.thread };
      if (resource) resources.set(JSON.stringify(resource), resource);
      else incomplete = true;
    }
    before = page.length === 100 ? page[page.length - 1].id : undefined;
  } while (before);
  if ([...reads].some(request => !downloads.has(request)) || [...downloads].some(request => !reads.has(request))) incomplete = true;
  return { resources: [...resources.values()], ...(incomplete && { incomplete: true }) };
}

const id = { type: "string", minLength: 1 };
const isRequester = (task: StoredMentionTask, context: ExecutionContext) =>
  context.actor.kind === "person" && context.actor.id === task.author && !agentCall(context);
const base = {
  version: 1, module: "automation", execution: "inline", channels: ["http", "mcp", "cli"], openWorld: false,
  leftOut: { automation: "People follow and answer mention tasks in the conversation that started them." },
} as const;

export function mentionViews(repository: AutomationRepository, registry: CapabilityRegistry, audit: AuditRepository | undefined,
  accept: (task: StoredMentionTask, answer: MentionTaskAnswer, context: ExecutionContext) => Promise<void>,
  onViewAsk?: (askId: string, context: ExecutionContext) => Promise<void>): Capability[] {
  async function read(id: string, context: ExecutionContext) {
    const task = await repository.mentionTask(context.workspace, id);
    if (!task) throw new WorkspaceError("not_found", "There is no such mention task.");
    const message = await mentionMessage(registry, task, context).catch(error => {
      if (!(error instanceof WorkspaceError) || error.code !== "not_found") throw error;
    });
    if (message && !message.removed && !message.unavailable) {
      if (await hasRemoteConflict(repository, task)) return { task, conflict: true };
      return { task, message };
    }
    // A member may still see the app's state reply after the source was removed or fell outside their history.
    let before: number | undefined;
    do {
      const page = await registry.execute("chat.message.list", { conversation: task.conversation, thread: task.thread, ...(before !== undefined && { before }) }, context) as {
        older: boolean; messages: { position: number; task?: { task: string } }[];
      };
      if (page.messages.some(row => row.task?.task === task.id)) return { task };
      before = page.older ? page.messages[0]?.position : undefined;
    } while (before !== undefined);
    throw new WorkspaceError("not_found", "There is no visible state message for this task.");
  }

  return [
    { definition: { ...base, id: mentionTaskCapabilities.get, kind: "query", effect: "none", idempotent: true,
      acts: [{ act: "read", resource: "workspace.task", target: "id" }],
      requires: { scopes: ["read"] }, description: "Reads a mention task in the caller's conversation history. Its answer follows access to the inputs it used. Only the author receives a grant request.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: mentionTaskViewSchema },
      async run(input, context): Promise<MentionTaskView> {
        const { task, message, conflict } = await read(String(input.id), context);
        const own = isRequester(task, context);
        const view = { id: task.id, conversation: task.conversation, thread: task.thread, state: task.state };
        if (conflict && own) return { ...view, reason: remoteMentionConflict };
        if (!message || task.state === "failed" && !own) return view;
        const reads = await taskReads(task, audit);
        // An answer kept back because someone here is outside whom the app may reply to is its author's alone (CHAT-103).
        if (task.kept === "audience" && !own) return view;
        if (!await canReadAnswer(registry, task, reads, context)) {
          return own && task.refused ? { ...view, reason: task.reason } : view;
        }
        if (own && task.waitReason === "input" && task.question && task.askId) {
          await onViewAsk?.(task.askId, context);
        }
        return { ...view, author: task.author, canCancel: own && !endedMention(task), ...((!reads.incomplete || reads.resources.length > 0) && { read: reads.resources }),
          ...(own && task.reason && { reason: task.reason }),
          ...(task.state === "completed" && { answer: task.answer }), ...(task.waitReason === "input" && task.question && { question: task.question,
            ...(own && task.askId && { ask: { id: task.askId, question: task.question } }) }),
          ...(own && task.waitReason && { waitReason: task.waitReason }),
          ...(own && task.waitReason === "grant" && { authorization_details: mentionGrantDetails(task), ...(task.grantUrl && { grantUrl: task.grantUrl }) }) };
      } },
    { definition: { ...base, id: mentionTaskCapabilities.answer, kind: "command", effect: "write", idempotent: false,
      acts: [{ act: "respond", resource: "workspace.task", target: "id" }],
      requires: { scopes: ["write"] }, description: "Answers a waiting agent in the caller's own mention task. A tool approval identifies the specific question and decision.",
      input: mentionTaskAnswerSchema,
      output: { type: "object", required: ["id"], properties: { id } } }, retainResult: false,
      async run(input: MentionTaskAnswer, context) {
        if (("answer" in input) === ("ask" in input)) throw new WorkspaceError("invalid_input", "Give either answer, or ask and allow.");
        const { task, message } = await read(input.id, context);
        if (!isRequester(task, context) || !message || !readableFiles(task, message)) throw new WorkspaceError("forbidden", "Only the author with access to the task may answer it.");
        if (task.waitReason !== "input" || task.reply) throw new WorkspaceError("conflict", "The task is not waiting for this answer.");
        const expected = task.remoteId ? "answer" : "ask";
        if (!(expected in input)) {
          throw new WorkspaceError("invalid_input", "Answer the question requested by this task.");
        }
        if ("ask" in input && input.ask !== task.askId) throw new WorkspaceError("conflict", "The approval question changed.");
        await accept(task, input, context);
        return { id: task.id };
      } },
  ];
}
