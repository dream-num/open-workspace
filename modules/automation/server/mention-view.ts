import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { chatTaskStates } from "@open-workspace/core/mention-task";
import { resourceRefSchema } from "@open-workspace/core/resource";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { mentionGrantDetails } from "./mention-dispatch.ts";
import type { AutomationRepository, StoredMentionTask } from "./repository.ts";

type Source = Pick<StoredMentionTask, "conversation" | "message">;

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

export async function mentionMessage(registry: CapabilityRegistry, task: Source, context: ExecutionContext) {
  return await registry.execute("chat.message.get", { conversation: task.conversation, message: task.message }, context) as Message;
}

export const endedMention = (task: StoredMentionTask) => ["cancelled", "failed", "completed"].includes(task.state);

export function readableFiles(task: StoredMentionTask, message: Message) {
  const readable = new Set(message.files.filter(file => file.state === "ok").map(file => file.id));
  return !message.removed && !message.unavailable && task.files.every(id => readable.has(id));
}

export async function canPostAnswer(registry: CapabilityRegistry, task: StoredMentionTask, context: ExecutionContext) {
  if (!task.files.length) return true;
  // The credential can read any named file. Protect that entire set even if a read receipt is unavailable.
  const check = await registry.execute("chat.file.check", { conversation: task.conversation, files: task.files }, context) as {
    files: { file: { id: string; state: string }; cannotOpen: unknown[] }[];
  };
  return task.files.every(id => check.files.some(row => row.file.id === id && row.file.state === "ok" && !row.cannotOpen.length));
}

/** Drive records downloads made through a task credential with the task, client, person and resource. */
export async function filesRead(task: StoredMentionTask, audit?: AuditRepository) {
  const seen = new Set(task.readFiles);
  if (!audit || !task.grant || seen.size === task.files.length) return [...seen];
  const named = new Set(task.files);
  let before: string | undefined;
  do {
    const page = await audit.list({ workspace: task.workspace, actor: task.author, capability: "drive.file.download",
      outcome: "done", from: task.dispatchStartedAt ?? task.createdAt, limit: 100, before,
      ...(task.files.length === 1 && { resource: task.files[0] }) });
    for (const record of page) {
      const who = record.delegation, file = record.operation?.resource;
      if (who?.task === task.id && who.client === task.connector && who.grant === task.grant
        && file?.workspace === task.workspace && file.type === "drive.file" && named.has(file.id)) seen.add(file.id);
    }
    before = page.length === 100 ? page[page.length - 1].id : undefined;
  } while (before && seen.size < named.size);
  return [...seen];
}

const id = { type: "string", minLength: 1 };
const base = {
  version: 1, module: "automation", execution: "inline", channels: ["http", "mcp", "cli"], openWorld: false,
  leftOut: { automation: "People follow and answer mention tasks in the conversation that started them." },
} as const;

export function mentionViews(repository: AutomationRepository, registry: CapabilityRegistry, audit: AuditRepository | undefined,
  accept: (task: StoredMentionTask, answer: string, context: ExecutionContext) => Promise<void>): Capability[] {
  async function read(id: string, context: ExecutionContext) {
    const task = await repository.mentionTask(context.workspace, id);
    if (!task) throw new WorkspaceError("not_found", "There is no such mention task.");
    const message = await mentionMessage(registry, task, context);
    if (message.removed) throw new WorkspaceError("not_found", "The mention was removed.");
    return { task, message };
  }

  return [
    { definition: { ...base, id: mentionTaskCapabilities.get, kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, description: "Reads a mention task in the caller's conversation history. Its answer is available only with access to the source files. Only the author receives a grant request.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: { type: "object", required: ["id", "conversation", "thread", "state"], additionalProperties: false,
        properties: { id, conversation: id, thread: id, state: { enum: chatTaskStates }, author: id, canCancel: { type: "boolean" },
          reason: id, answer: { type: "string" }, read: { type: "array", items: resourceRefSchema }, question: { type: "string" }, ask: { type: "object", properties: { id, question: id } },
          waitReason: { enum: ["grant", "input"] }, authorization_details: { type: "array", items: { type: "object" } }, grantUrl: id } } },
      async run(input, context) {
        const { task, message } = await read(String(input.id), context);
        const own = task.author === context.actor.id;
        const view = { id: task.id, conversation: task.conversation, thread: task.thread, state: task.state };
        const visible = readableFiles(task, message);
        if (!own && !visible) return view;
        let ask: { id: string; question: string } | undefined;
        if (own && visible && task.question && !task.remoteId && task.waitReason === "input") {
          const current = await registry.execute("copilot.run.read", { id: task.id }, context) as { run: { ask?: typeof ask } };
          if (current.run.ask) ask = { id: current.run.ask.id, question: current.run.ask.question };
        }
        const receipts = visible ? (task.readFiles ?? await filesRead(task, audit)).map(id => ({ workspace: task.workspace, type: "drive.file", id })) : undefined;
        return { ...view, author: task.author, canCancel: own && !endedMention(task), ...(receipts && { read: receipts }), ...(own && task.reason && { reason: task.reason }),
          ...(visible && task.state === "completed" && { answer: task.answer }), ...(visible && own && task.question && { question: task.question, ...(ask && { ask }) }),
          ...(own && task.waitReason && { waitReason: task.waitReason }),
          ...(own && visible && task.waitReason === "grant" && { authorization_details: mentionGrantDetails(task), ...(task.grantUrl && { grantUrl: task.grantUrl }) }) };
      } },
    { definition: { ...base, id: mentionTaskCapabilities.answer, kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, description: "Answers a waiting agent in the caller's own mention task. A tool approval identifies the specific question and decision.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id, answer: { ...id, maxLength: 4096 }, ask: id, allow: { type: "boolean" } },
        oneOf: [{ required: ["answer"], not: { anyOf: [{ required: ["ask"] }, { required: ["allow"] }] } }, { required: ["ask", "allow"], not: { required: ["answer"] } }] },
      output: { type: "object", required: ["id"], properties: { id } } }, retainResult: false,
      async run(input, context) {
        const { task, message } = await read(String(input.id), context);
        if (task.author !== context.actor.id || !readableFiles(task, message)) throw new WorkspaceError("forbidden", "Only the author with access to the task may answer it.");
        if (task.waitReason !== "input" || task.reply) throw new WorkspaceError("conflict", "The task is not waiting for this answer.");
        if (task.remoteId && typeof input.answer === "string") await accept(task, input.answer, context);
        else if (!task.remoteId && input.ask && typeof input.allow === "boolean") {
          await registry.execute("copilot.run.answer", { id: task.id, ask: input.ask, allow: input.allow }, context);
        } else throw new WorkspaceError("invalid_input", "Answer the question requested by this task.");
        return { id: task.id };
      } },
  ];
}
