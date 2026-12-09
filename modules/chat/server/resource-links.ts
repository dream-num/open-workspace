import type { ChatMessage } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ResolvedCard,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import type {
  ResourceLinkModuleResolver,
  ResourceLinkResolveItem,
} from "@open-workspace/server-core/resource-links";
import type { ChatRepository } from "./repository.ts";

/*
 * Chat workspace resource links and per-reader card resolver (LK2; CHAT-129).
 *
 * Matches Chat's real message and thread routes (`#/chat/c/:conversation/...`) and resolves each item strictly
 * through Chat's membership, history-window, and guest rules (`locate` + `message`). Non-members, callers outside the
 * message's history window, missing references, and cross-organization links always receive `{ ref, state: "restricted" }`
 * with no private metadata.
 */

export const chatResourceLinks: ResourceLinkDeclaration = {
  module: "chat",
  patterns: [
    "#/chat/c/:conversation/t/:thread/m/:message",
    "#/chat/c/:conversation/m/:message",
    "#/chat/c/:conversation/t/:thread",
  ],
  types: ["chat.message", "chat.thread"],
  patternTypes: {
    "#/chat/c/:conversation/t/:thread/m/:message": "chat.message",
    "#/chat/c/:conversation/m/:message": "chat.message",
    "#/chat/c/:conversation/t/:thread": "chat.thread",
  },
};

interface ChatReader {
  locate(
    context: ExecutionContext,
    input: { conversation: string; thread?: string; message?: string },
  ): Promise<{ conversation: "ok" | "unavailable"; thread: "ok" | "removed" | "missing" | "none" | "unknown"; message: "ok" | "removed" | "missing" | "none" | "unknown" }>;
  message(context: ExecutionContext, input: { conversation: string; message: string }): Promise<ChatMessage>;
}

function restrictedOf(item: ResourceLinkResolveItem): ResolvedCard {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  };
}

export function chatResourceLinkResolver(options: {
  repository: ChatRepository;
  chat: ChatReader;
}): ResourceLinkModuleResolver {
  const { repository, chat } = options;

  return {
    declaration: chatResourceLinks,
    async resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]> {
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== "chat.message" && item.ref.type !== "chat.thread") {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }
        const stored = await repository.message(context.workspace, item.ref.id);
        if (!stored || stored.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }
        const expectedConversation = item.target?.params?.conversation;
        if (expectedConversation && expectedConversation !== stored.conversation) {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.type === "chat.thread" && stored.thread) {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.type === "chat.message" && item.target?.thread && stored.thread !== item.target.thread) {
          results.push(restrictedOf(item));
          continue;
        }

        const located = await chat.locate(
          context,
          item.ref.type === "chat.thread"
            ? { conversation: stored.conversation, thread: stored.id }
            : { conversation: stored.conversation, ...(stored.thread ? { thread: stored.thread } : {}), message: stored.id },
        ).catch(() => undefined);

        if (!located || located.conversation !== "ok") {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.type === "chat.message") {
          if (located.message === "removed") {
            results.push({
              ref: item.ref,
              ...(item.target ? { target: item.target } : {}),
              ...(item.url ? { url: item.url } : {}),
              state: "deleted",
            });
            continue;
          }
          if (located.message !== "ok") {
            results.push(restrictedOf(item));
            continue;
          }
        } else if (located.thread !== "ok") {
          results.push(restrictedOf(item));
          continue;
        }

        const view = await chat.message(context, { conversation: stored.conversation, message: stored.id }).catch(() => undefined);
        const membership = await repository.conversationMembership(context.workspace, stored.conversation, context.actor.id);
        if (!view || !membership || membership.conversation.deletedAt || membership.member.state !== "active") {
          results.push(restrictedOf(item));
          continue;
        }

        const compactText = view.text?.trim().replace(/\s+/g, " ");
        const fallbackTitle = membership.conversation.name?.trim()
          || (item.ref.type === "chat.thread" ? "Chat thread" : "Chat message");
        const name = compactText
          ? (compactText.length > 120 ? `${compactText.slice(0, 117)}...` : compactText)
          : fallbackTitle;
        const ownerId = view.sender.id || stored.sender || "unknown";
        const ownerName = view.sender.name || ownerId;
        const isManager = membership.member.role === "manager";
        const threadId = stored.thread ?? (item.ref.type === "chat.thread" ? stored.id : undefined);

        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "message",
          name,
          owner: {
            id: ownerId,
            name: ownerName,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(stored.editedAt ?? stored.sentAt ?? 0)),
          },
          reader: {
            role: isManager ? "manager" : "editor",
            canShare: false,
            canManage: isManager,
          },
          summarize: false,
          details: {
            conversationId: stored.conversation,
            ...(membership.conversation.name ? { conversationName: membership.conversation.name } : {}),
            ...(threadId ? { threadId } : {}),
            sentAt: stored.sentAt,
            ...(compactText ? { excerpt: compactText.slice(0, 240) } : {}),
            ...(view.replies ? { replyCount: view.replies.replies } : {}),
          },
        });
      }
      return results;
    },
  };
}
