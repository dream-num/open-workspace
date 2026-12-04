import { randomUUID } from "node:crypto";
import { MESSAGE } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { MeetingConversationPosts } from "@open-workspace/server-core/chat-posts";
import { audienceReading } from "./everyone.ts";
import type { ChatRepository } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Posting meeting minutes back to a linked Chat conversation (MA9; requirements-agent-host, AGH-180, AGH-010, AGH-011;
 * Owner Decision #10; HAT-61). Exposed through `MEETING_CONVERSATION_POSTS` so Meet posts into Chat without importing
 * Chat.
 *
 * - Enforces conversation existence, unencrypted space/conversation check, active non-guest host membership (CHAT-064),
 *   and AX2 audience safety (including CHAT-004 thread visibility when posting into a thread).
 * - Uses `chat.sendAsAgent` with `files: [file]` and `share: "viewer" | "editor"`, which grants Drive access to the
 *   conversation so membership changes (Mei joins -> can open; Bob leaves -> loses access) apply automatically
 *   (CHAT-041), renders a standard Drive file card whose cover refreshes on entering the conversation (CHAT-040),
 *   and labels the message as the hosting agent (WSA-031).
 */

export function meetingConversationPosts(deps: {
  chat: Pick<Chat, "within" | "rolesOf" | "people" | "sendAsAgent">;
  repository: ChatRepository;
  audiences(): Audiences | undefined;
  isOn(workspace: string): Promise<boolean>;
}): MeetingConversationPosts {
  const { chat, repository, isOn } = deps;
  const readingOf = audienceReading({ audiences: deps.audiences });

  return {
    async canLink(context, conversation, thread) {
      if (!await isOn(context.workspace)) return false;
      try {
        const { conversation: conv, member, role } = await chat.within(context, conversation);
        if (conv.deletedAt || conv.encrypted || role === "guest") return false;
        if (thread) {
          const root = await repository.message(context.workspace, thread);
          if (!root || root.conversation !== conversation || root.thread || root.removedAt || root.position < member.firstPosition) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    },

    async postMinutes(input) {
      const { workspace, conversation, thread, id, host, agent, text, file, share, meetId } = input;
      if (!await isOn(workspace)) {
        throw new WorkspaceError("not_enabled", "Chat is turned off for this organization.");
      }

      // Deduplicate against CA6 space meetings if the space agent already posted minutes for this Meet meeting.
      if (meetId) {
        const existingSpaceMeeting = await repository.spaceMeetingByMeet(workspace, meetId);
        if (existingSpaceMeeting?.minutesMessageId && existingSpaceMeeting.conversation === conversation) {
          return {
            messageId: existingSpaceMeeting.minutesMessageId,
            conversation: existingSpaceMeeting.conversation,
            ...(existingSpaceMeeting.thread ? { thread: existingSpaceMeeting.thread } : {}),
            file: existingSpaceMeeting.minutesFileId ?? file,
            share: existingSpaceMeeting.minutesShare ?? share,
          };
        }
      }

      const conv = await repository.conversation(workspace, conversation);
      if (!conv || conv.deletedAt) {
        throw new WorkspaceError("not_found", "The meeting's linked conversation no longer exists.");
      }
      if (conv.encrypted) {
        throw new WorkspaceError("precondition_failed", "Minutes cannot be posted automatically into an encrypted conversation.");
      }

      // Standing check (AGH-004, CHAT-064): host must still be an active non-guest member of both the org and the conversation.
      const roles = await chat.rolesOf(workspace, [host]);
      const hostRole = roles.get(host);
      if (!hostRole || hostRole === "guest") {
        throw new WorkspaceError("forbidden", "The meeting host is no longer an active member of this organization.");
      }
      const member = await repository.member(workspace, conversation, host);
      if (!member || member.state !== "active") {
        throw new WorkspaceError("forbidden", "The meeting host is no longer a member of the linked conversation.");
      }
      const hostPerson = (await chat.people(workspace, [host])).get(host);
      const hostName = hostPerson?.name ?? host;

      const sharerContext: ExecutionContext = {
        workspace,
        role: hostRole,
        actor: { id: host, name: hostName, kind: "person" },
        scopes: ["read", "write"],
        channel: "automation",
        requestId: randomUUID(),
      };
      const agentContext: ExecutionContext = {
        ...sharerContext,
        actor: { id: host, name: hostName, kind: "person", agent: { id: agent.id, name: agent.name } },
      };

      const everyone = await readingOf(workspace, conv);
      const verifyAudience = async () => {
        const audiences = deps.audiences();
        if (!audiences) {
          throw new WorkspaceError("forbidden", "The audience service is unavailable, so conversation safety cannot be checked.");
        }
        const liveAudience = await audiences.of({ workspace, type: "chat.conversation", id: conversation });
        if (!liveAudience) {
          throw new WorkspaceError("forbidden", "The linked conversation's current audience cannot be verified.");
        }
        if (thread) {
          const root = await repository.message(workspace, thread);
          if (!root || root.conversation !== conversation || root.removedAt) {
            throw new WorkspaceError("not_found", "The meeting's originating thread is no longer available.");
          }
          const [readable] = await everyone([{ workspace, type: MESSAGE, id: thread }]);
          if (!readable) {
            throw new WorkspaceError("forbidden", "Not every current member of this conversation can read the originating thread.");
          }
        }
      };

      await verifyAudience();

      const posted = await chat.sendAsAgent(
        agentContext,
        {
          conversation,
          ...(thread ? { thread } : {}),
          text,
          files: [file],
          share,
          id,
        },
        {
          id: agent.id,
          name: agent.name,
          reader: host,
          ...(agent.face ? { face: agent.face } : {}),
        },
        verifyAudience,
        sharerContext,
      );

      return {
        messageId: posted.id,
        conversation,
        ...(thread ? { thread } : {}),
        file,
        share,
      };
    },
  };
}
