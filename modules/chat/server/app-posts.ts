import { createHash, randomUUID } from "node:crypto";
import { CONVERSATION } from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { AnswerKept } from "@open-workspace/chat-contracts";
import { outsideAudience, type ChatPostReach, type ChatPosts, type ChatPostTarget, type ChatTaskState } from "@open-workspace/server-core/chat-posts";
import type { MentionableConnector } from "@open-workspace/server-core/mentionable";
import type { ChatProvider, ProviderEvent, ProviderMessage } from "./provider.ts";
import type { ChatRepository, StoredConversation, StoredMessage } from "./repository.ts";

interface Dependencies {
  repository: ChatRepository;
  provider: Pick<ChatProvider, "send" | "edit" | "read" | "redact">;
  audit: AuditRepository;
  admit(input: ChatPostTarget): Promise<{ conversation: StoredConversation; root: StoredMessage; connector: MentionableConnector } | undefined>;
  projectSent(context: ExecutionContext, conversation: StoredConversation, event: ProviderEvent): Promise<StoredMessage | undefined>;
  /** Why a post may not reach this conversation's members, or nothing when it may (CHAT-103). */
  outside(workspace: string, conversation: StoredConversation, reach: ChatPostReach): Promise<{ kept: AnswerKept; message: string } | undefined>;
  now?: () => number;
}

const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Track a service edit so retention can settle the same Matrix transaction after a worker restart. */
export async function trackAppEdit(repository: ChatRepository, workspace: string, id: string, transaction: string, pending: boolean) {
  await repository.atomically(workspace, async (store) => {
    const state = await store.editState(workspace, id);
    if (!state || state.retaining) throw new WorkspaceError("not_found", "The app's message was removed.");
    if (state.pending.includes(transaction) === pending) return;
    await store.putEditState(workspace, id, { ...state,
      pending: pending ? [...state.pending, transaction] : state.pending.filter(entry => entry !== transaction) });
  });
}

/** The app has no workspace session. Its caller must still be admitted in the thread on every call, including a retry. */
export function chatPosts({ repository, provider, admit, projectSent, outside, audit, now = Date.now }: Dependencies): ChatPosts {
  async function write(id: string, input: ChatPostTarget & ChatPostReach & { task?: string }, text: string, update?: { state: ChatTaskState; sequence: number; kept?: AnswerKept }) {
    const { workspace, connector, requester, thread, task } = input;
    const context: ExecutionContext = {
      workspace, actor: { id: connector, kind: "service", name: connector }, channel: "automation",
      scopes: ["write"], requestId: randomUUID(), ...(task ? { taskId: task } : {}),
    };
    let outcome: "done" | ErrorCode = "done";
    try {
      const target = await admit(input);
      if (!target) throw new WorkspaceError("forbidden", "This app is not admitted to post in this thread for the requester.");
      context.actor.name = target.connector.name;
      const { conversation, root } = target;
      const room = conversation.room;
      if (!room) throw new WorkspaceError("unavailable", "This conversation is not ready on the message server yet.");
      if (update && (!Number.isSafeInteger(update.sequence) || update.sequence < 0)) throw new WorkspaceError("invalid_input", "A task state needs a nonnegative integer sequence.");
      if (!update && (!text.trim() || text.length > MESSAGE_LIMIT)) throw new WorkspaceError("invalid_input", `An app's message needs text of at most ${MESSAGE_LIMIT} characters.`);
      // Checked again on a retry: who is in the conversation now decides, not who was in it at the first try.
      if (!update && (input.audience !== undefined || input.files?.length)) {
        const why = await outside(workspace, conversation, { audience: input.audience, files: input.files });
        if (why) throw new WorkspaceError("forbidden", why.message, { detail: { reason: outsideAudience, kept: why.kept } });
      }
      const message: ProviderMessage = {
        id, text, root: root.eventId, mentions: [], everyone: false, files: [],
        app: { connector, name: target.connector.name, requester, ...(task ? { task } : {}), ...update },
      };
      let stored = await repository.message(workspace, id);
      if (!stored) {
        // Matrix returns the first post for the transaction, even if a competing draft named the same message id.
        const sent = await provider.send(workspace, room, connector, message, "app-post-" + digest(id));
        if (sent.message.id !== id || sent.message.app?.connector !== connector || sent.message.app.requester !== requester || sent.message.root !== root.eventId
          || sent.message.app.task !== task || Boolean(sent.message.app.state) !== Boolean(update)) throw new WorkspaceError("conflict", "That message id is taken.");
        stored = await projectSent(context, conversation, sent)
          ?? await repository.message(workspace, id);
        if (stored?.eventId !== sent.eventId) await provider.redact(workspace, room, sent.eventId, "The message id was already in use.");
      }
      if (!stored || stored.conversation !== conversation.id || stored.thread !== thread || stored.sender !== connector
        || !stored.app || stored.app.requester !== requester || stored.app.task !== task || Boolean(stored.app.state) !== Boolean(update)) {
        throw new WorkspaceError("conflict", "That message id is taken.");
      }
      if (stored.removedAt) throw new WorkspaceError("not_found", "The app's message was removed.");
      if (update && (stored.stateSequence === undefined || update.sequence > stored.stateSequence)) {
        const transaction = "app-edit-" + digest(id, String(update.sequence));
        await trackAppEdit(repository, workspace, id, transaction, true);
        const sent = await provider.edit(workspace, room, connector, stored.eventId, message, transaction);
        const edit = (await provider.read(workspace, room, [sent.eventId])).get(sent.eventId);
        if (edit?.type !== "edit" || edit.target !== stored.eventId || edit.message.app?.sequence !== update.sequence
          || edit.message.app.connector !== connector || edit.message.app.requester !== requester || edit.message.app.task !== task) {
          throw new WorkspaceError("unavailable", "The app's updated message is unavailable on the message server.");
        }
        await projectSent(context, conversation, edit);
        await trackAppEdit(repository, workspace, id, transaction, false);
      }
      return id;
    } catch (error) {
      outcome = error instanceof WorkspaceError ? error.code : "internal";
      throw error;
    } finally {
      await audit.add({
        id: context.requestId, requestId: context.requestId, workspace, at: now(), channel: context.channel, actor: context.actor,
        capability: update ? "chat.app.setState" : "chat.app.post", outcome, ...(task ? { taskId: task } : {}),
        operation: { service: connector, onBehalfOf: requester, parent: { workspace, type: CONVERSATION, id: input.conversation },
          resource: { workspace, type: "chat.message", id } },
      });
    }
  }

  return {
    post: (input) => write(input.id ?? randomUUID(), input, input.text),
    setState: (input) => write(digest("app-state", input.conversation, input.thread, input.task), input, "", { state: input.state, sequence: input.sequence, ...(input.kept && { kept: input.kept }) }),
  };
}
