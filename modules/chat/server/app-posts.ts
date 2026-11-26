import { createHash, randomUUID } from "node:crypto";
import { CONVERSATION } from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { ChatPosts, ChatPostTarget, ChatTaskState } from "@open-workspace/server-core/chat-posts";
import type { MentionableConnector } from "@open-workspace/server-core/mentionable";
import type { ChatProvider, ProviderEvent, ProviderMessage } from "./provider.ts";
import type { ChatRepository, StoredConversation, StoredMessage } from "./repository.ts";

interface Dependencies {
  repository: ChatRepository;
  provider: Pick<ChatProvider, "send" | "edit" | "read" | "redact">;
  audit: AuditRepository;
  admit(input: ChatPostTarget): Promise<{ conversation: StoredConversation; root: StoredMessage; connector: MentionableConnector } | undefined>;
  projectSent(context: ExecutionContext, conversation: StoredConversation, event: ProviderEvent): Promise<StoredMessage | undefined>;
  now?: () => number;
}

const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** The app has no workspace session. Its caller must still be admitted in the thread on every call, including a retry. */
export function chatPosts({ repository, provider, admit, projectSent, audit, now = Date.now }: Dependencies): ChatPosts {
  async function write(id: string, input: ChatPostTarget & { task?: string }, text: string, state?: ChatTaskState) {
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
      if (!state && (!text.trim() || text.length > MESSAGE_LIMIT)) throw new WorkspaceError("invalid_input", `An app's message needs text of at most ${MESSAGE_LIMIT} characters.`);
      const message: ProviderMessage = {
        id, text, root: root.eventId, mentions: [], everyone: false, files: [],
        app: { connector, name: target.connector.name, requester, ...(task ? { task } : {}), ...(state ? { state } : {}) },
      };
      let stored = await repository.message(workspace, id);
      if (!stored) {
        // Matrix returns the first post for the transaction, even if a competing draft named the same message id.
        const sent = await provider.send(workspace, room, connector, message, "app-post-" + digest(id));
        if (sent.message.id !== id || sent.message.app?.connector !== connector || sent.message.app.requester !== requester || sent.message.root !== root.eventId
          || sent.message.app.task !== task || Boolean(sent.message.app.state) !== Boolean(state)) throw new WorkspaceError("conflict", "That message id is taken.");
        stored = await projectSent(context, conversation, sent)
          ?? await repository.message(workspace, id);
        if (stored?.eventId !== sent.eventId) await provider.redact(workspace, room, sent.eventId, "The message id was already in use.");
      }
      if (!stored || stored.conversation !== conversation.id || stored.thread !== thread || stored.sender !== connector
        || !stored.app || stored.app.requester !== requester || stored.app.task !== task || Boolean(stored.app.state) !== Boolean(state)) {
        throw new WorkspaceError("conflict", "That message id is taken.");
      }
      if (stored.removedAt) throw new WorkspaceError("not_found", "The app's message was removed.");
      if (state && stored.app.state !== state) {
        // A task can go back to a previous state. Base the edit on the revision as well as the value being written.
        const transaction = "app-edit-" + digest(id, stored.editEvent ?? stored.eventId, state);
        await repository.atomically(workspace, async (store) => {
          const edit = await store.editState(workspace, id);
          if (!edit || edit.retaining) throw new WorkspaceError("not_found", "The app's message was removed.");
          if (!edit.pending.includes(transaction)) await store.putEditState(workspace, id, { ...edit, pending: [...edit.pending, transaction] });
        });
        const sent = await provider.edit(workspace, room, connector, stored.eventId, message, transaction);
        const edit = (await provider.read(workspace, room, [sent.eventId])).get(sent.eventId);
        if (edit?.type !== "edit" || edit.target !== stored.eventId || edit.message.app?.state !== state
          || edit.message.app.connector !== connector || edit.message.app.requester !== requester || edit.message.app.task !== task) {
          throw new WorkspaceError("unavailable", "The app's updated message is unavailable on the message server.");
        }
        await projectSent(context, conversation, edit);
        await repository.atomically(workspace, async (store) => {
          const edit = await store.editState(workspace, id);
          if (!edit || edit.retaining) throw new WorkspaceError("not_found", "The app's message was removed.");
          await store.putEditState(workspace, id, { ...edit, pending: edit.pending.filter((entry) => entry !== transaction) });
        });
      }
      return id;
    } catch (error) {
      outcome = error instanceof WorkspaceError ? error.code : "internal";
      throw error;
    } finally {
      await audit.add({
        id: context.requestId, requestId: context.requestId, workspace, at: now(), channel: context.channel, actor: context.actor,
        capability: state ? "chat.app.setState" : "chat.app.post", outcome, ...(task ? { taskId: task } : {}),
        operation: { service: connector, onBehalfOf: requester, parent: { workspace, type: CONVERSATION, id: input.conversation },
          resource: { workspace, type: "chat.message", id } },
      });
    }
  }

  return {
    post: (input) => write(input.id ?? randomUUID(), input, input.text),
    setState: (input) => write(digest("app-state", input.conversation, input.thread, input.task), input, "", input.state),
  };
}
