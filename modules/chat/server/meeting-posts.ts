import { randomUUID } from "node:crypto";
import { MESSAGE } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { MeetingConversationPosts } from "@open-workspace/server-core/chat-posts";
import { audienceReading } from "./everyone.ts";
import type { ChatRepository, StoredSpaceMeeting } from "./repository.ts";
import type { Chat } from "./service.ts";

const CLAIM_LEASE_MS = 60_000;

/*
 * Posting meeting minutes back to a linked Chat conversation (MA9; requirements-agent-host, AGH-180, AGH-010, AGH-011;
 * Owner Decision #10; HAT-61). Exposed through `MEETING_CONVERSATION_POSTS` so Meet posts into Chat without importing
 * Chat.
 *
 * - Enforces conversation existence, unencrypted space/conversation check, active non-guest host membership (CHAT-064),
 *   and AX2 audience safety (including CHAT-004 thread visibility when posting into a thread).
 * - Uses `chat.sendAsAgent` with `files: [file]` and `share: "viewer" | "commenter" | "editor"`, which grants Drive access to the
 *   conversation so membership changes (Mei joins -> can open; Bob leaves -> loses access) apply automatically
 *   (CHAT-041), renders a standard Drive file card whose cover refreshes on entering the conversation (CHAT-040),
 *   and labels the message as the hosting agent (WSA-031).
 */

export function meetingConversationPosts(deps: {
  chat: Pick<Chat, "within" | "rolesOf" | "people" | "sendAsAgent">;
  repository: ChatRepository;
  audiences(): Audiences | undefined;
  isOn(workspace: string): Promise<boolean>;
  now?: () => number;
}): MeetingConversationPosts {
  const { chat, repository, isOn } = deps;
  const now = deps.now ?? (() => Date.now());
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

      // Atomically coordinate with CA6 space meetings (modules/chat/server/meetings.ts) via `minutesClaim` and
      // `minutesMessageId` so only ONE minutes card is ever posted regardless of whether MA9 or CA6 runs first.
      let claimedSpaceMeetingId: string | undefined;
      const claimToken = randomUUID();
      if (meetId) {
        const claim = await repository.atomically(workspace, async (store) => {
          const existing = await store.spaceMeetingByMeet(workspace, meetId);
          if (!existing || existing.conversation !== conversation) return { kind: "none" as const };
          if (existing.minutesMessageId) return { kind: "done" as const, meeting: existing };
          const at = now();
          if (existing.minutesClaim && at - existing.minutesClaim.at < CLAIM_LEASE_MS) {
            throw new WorkspaceError("conflict", "Meeting minutes are already being posted. Try again in a moment.");
          }
          const claimed: StoredSpaceMeeting = {
            ...existing,
            minutesClaim: { token: claimToken, at },
            updatedAt: at,
            version: existing.version + 1,
          };
          if (!await store.swapSpaceMeeting(claimed, existing.version)) {
            throw new WorkspaceError("conflict", "Meeting minutes are already being posted. Try again in a moment.");
          }
          return { kind: "claimed" as const, meeting: claimed };
        });
        if (claim.kind === "done") {
          return {
            messageId: claim.meeting.minutesMessageId!,
            conversation: claim.meeting.conversation,
            ...(claim.meeting.thread ? { thread: claim.meeting.thread } : {}),
            file: claim.meeting.minutesFileId ?? file,
            share: claim.meeting.minutesShare ?? share,
          };
        }
        if (claim.kind === "claimed") claimedSpaceMeetingId = claim.meeting.id;
      }

      const releaseClaim = async () => {
        if (!claimedSpaceMeetingId) return;
        const targetId = claimedSpaceMeetingId;
        await repository.atomically(workspace, async (store) => {
          const latest = await store.spaceMeeting(workspace, targetId);
          if (!latest || latest.minutesClaim?.token !== claimToken) return;
          const { minutesClaim: _drop, ...rest } = latest;
          await store.swapSpaceMeeting({ ...rest, updatedAt: now(), version: latest.version + 1 }, latest.version);
        }).catch(() => undefined);
      };

      try {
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

        if (claimedSpaceMeetingId) {
          const targetId = claimedSpaceMeetingId;
          await repository.atomically(workspace, async (store) => {
            const latest = await store.spaceMeeting(workspace, targetId);
            if (!latest) return;
            const { minutesClaim: _drop, ...rest } = latest;
            const completed: StoredSpaceMeeting = {
              ...rest,
              state: "completed",
              minutesMessageId: posted.id,
              minutesFileId: file,
              minutesShare: share,
              updatedAt: now(),
              version: latest.version + 1,
            };
            await store.swapSpaceMeeting(completed, latest.version);
          });
        }

        return {
          messageId: posted.id,
          conversation,
          ...(thread ? { thread } : {}),
          file,
          share,
        };
      } catch (error) {
        await releaseClaim();
        throw error;
      }
    },
  };
}
