import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import { mentionTaskAnswerSchema, mentionTaskViewSchema, type MentionTaskAnswer, type MentionTaskView } from "@open-workspace/core/mention-task";
import type { AgentRuns } from "@open-workspace/server-core/agent-runs";
import { agentCall } from "@open-workspace/server-core/agents";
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
const isRequester = (task: StoredMentionTask, context: ExecutionContext) =>
  context.actor.kind === "person" && context.actor.id === task.author && !agentCall(context);
const base = {
  version: 1, module: "automation", execution: "inline", channels: ["http", "mcp", "cli"], openWorld: false,
  leftOut: { automation: "People follow and answer mention tasks in the conversation that started them." },
} as const;

export function mentionViews(repository: AutomationRepository, registry: CapabilityRegistry, audit: AuditRepository | undefined,
  accept: (task: StoredMentionTask, answer: string, context: ExecutionContext) => Promise<void>, runs: () => AgentRuns | undefined): Capability[] {
  async function read(id: string, context: ExecutionContext) {
    const task = await repository.mentionTask(context.workspace, id);
    if (!task) throw new WorkspaceError("not_found", "There is no such mention task.");
    const message = await mentionMessage(registry, task, context);
    return { task, message };
  }

  return [
    { definition: { ...base, id: mentionTaskCapabilities.get, kind: "query", effect: "none", idempotent: true,
      requires: { scopes: ["read"] }, description: "Reads a mention task in the caller's conversation history. Its answer is available only with access to the source files. Only the author receives a grant request.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } },
      output: mentionTaskViewSchema },
      async run(input, context): Promise<MentionTaskView> {
        const { task, message } = await read(String(input.id), context);
        const own = isRequester(task, context);
        const view = { id: task.id, conversation: task.conversation, thread: task.thread, state: task.state };
        if (!readableFiles(task, message)) return view;
        const receipts = (task.readFiles ?? await filesRead(task, audit)).map(id => ({ workspace: task.workspace, type: "drive.file", id }));
        return { ...view, author: task.author, canCancel: own && !endedMention(task), read: receipts, ...(own && task.reason && { reason: task.reason }),
          ...(task.state === "completed" && { answer: task.answer }), ...(task.waitReason === "input" && task.question && { question: task.question,
            ...(own && task.askId && { ask: { id: task.askId, question: task.question } }) }),
          ...(own && task.waitReason && { waitReason: task.waitReason }),
          ...(own && task.waitReason === "grant" && { authorization_details: mentionGrantDetails(task), ...(task.grantUrl && { grantUrl: task.grantUrl }) }) };
      } },
    { definition: { ...base, id: mentionTaskCapabilities.answer, kind: "command", effect: "write", idempotent: false,
      requires: { scopes: ["write"] }, description: "Answers a waiting agent in the caller's own mention task. A tool approval identifies the specific question and decision.",
      input: mentionTaskAnswerSchema,
      output: { type: "object", required: ["id"], properties: { id } } }, retainResult: false,
      async run(input: MentionTaskAnswer, context) {
        const { task, message } = await read(input.id, context);
        if (!isRequester(task, context) || !readableFiles(task, message)) throw new WorkspaceError("forbidden", "Only the author with access to the task may answer it.");
        if (task.waitReason !== "input" || task.reply) throw new WorkspaceError("conflict", "The task is not waiting for this answer.");
        if (task.remoteId && "answer" in input) await accept(task, input.answer, context);
        else if (!task.remoteId && "ask" in input) {
          if (input.ask !== task.askId) throw new WorkspaceError("conflict", "The approval question changed.");
          const agent = runs();
          if (!agent) throw new WorkspaceError("not_configured", "The Workspace Agent is not installed.");
          await agent.answer({ task: task.id, ask: input.ask, allow: input.allow }, context);
        } else throw new WorkspaceError("invalid_input", "Answer the question requested by this task.");
        return { id: task.id };
      } },
  ];
}
