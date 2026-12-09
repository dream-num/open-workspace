import { createHash } from "node:crypto";
import { CONVERSATION, MESSAGE } from "@open-workspace/chat-contracts";
import type { AudiencePrincipal } from "@open-workspace/core/audience";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AudienceReader, AudienceSource } from "@open-workspace/server-core/audiences";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { canReadMessage } from "./lifecycle.ts";
import type { ChatRepository, StoredConversation, StoredMember } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Chat for the audience service (AX2; requirements-agent-host, AGH-010, AGH-011; docs/design/agent-host.md, section
 * 9). Chat owns two answers and gives them to the port, so that an agent that posts where others read uses only what
 * all of them may read, and neither Knowledge nor Copilot imports Chat.
 *
 * - Who is present in a conversation: its active members, guests among them, each with their role in the
 *   organization. A member the organization suspended or removed who is still an active member of the conversation is
 *   listed as present too, as RTC lists one still in a call: the audience service then finds that they are no member
 *   and lets nothing be used there until the conversation is put right. A guest stays in the audience even where the
 *   organization turned guests off for Chat, since leaving a person out can only widen what is said. The revision
 *   changes with who is a member and with the history each was given, since either changes what the members read.
 * - Whether one person reads a message: the rule Chat's own reads use. An active member of the message's
 *   conversation, from the first message they were given (CHAT-004), for a message that is still there. A member
 *   added without earlier history therefore keeps earlier messages out of a public answer. An encrypted
 *   conversation's messages are readable to no audience: the server holds none of their text.
 */

const own = (resource: ResourceRef, type: string, workspace: string) => resource.type === type && resource.workspace === workspace && resource.source === undefined;

export function chatAudience(chat: Pick<Chat, "within" | "currentReader"> & { now?: () => number }, repository: ChatRepository, memberships: Pick<Memberships, "roles"> | undefined): { source: AudienceSource; reader: AudienceReader } {
  return {
    source: {
      place: CONVERSATION,
      async present(workspace, place) {
        const conversation = await repository.conversation(workspace, place);
        if (!conversation || conversation.deletedAt) return undefined;
        const active = (await repository.members(workspace, place)).filter((member) => member.state === "active");
        const roles = memberships?.roles ? await memberships.roles(workspace, active.map((member) => member.user)) : undefined;
        // Someone with no role in the organization now is listed as a guest: the audience service reads the roles again and refuses.
        const principals = active.map((member): AudiencePrincipal => ({ id: member.user, role: roles ? roles.get(member.user) ?? "guest" : "member" }));
        const revision = createHash("sha256").update(JSON.stringify(active.map((member) => [member.user, member.firstPosition]).sort(([left], [right]) => String(left) < String(right) ? -1 : 1))).digest("base64url");
        return { workspace, place: { type: CONVERSATION, id: place }, revision, principals };
      },
    },
    reader: {
      type: MESSAGE,
      async reads(context, resources) {
        const reader = await chat.currentReader(context);
        if (!reader) return resources.map(() => false);
        const at = chat.now ? chat.now() : Date.now();
        const memberships = new Map<string, { member: StoredMember; conversation: StoredConversation } | undefined>();
        // The messages in one read, then each conversation once.
        const found = new Map((await repository.messagesById(context.workspace, [...new Set(resources.filter((resource) => own(resource, MESSAGE, context.workspace)).map((resource) => resource.id))]))
          .map((message) => [message.id, message]));
        const answers: boolean[] = [];
        for (const resource of resources) {
          const message = own(resource, MESSAGE, context.workspace) ? found.get(resource.id) : undefined;
          if (!message || message.removedAt) { answers.push(false); continue; }
          if (!memberships.has(message.conversation)) {
            memberships.set(message.conversation, await chat.within(reader, message.conversation).then((found) => found.conversation.encrypted || found.conversation.kind === "ephemeral" ? undefined : found, (error: unknown) => {
              if (error instanceof WorkspaceError) return undefined;
              throw error;
            }));
          }
          const current = memberships.get(message.conversation);
          answers.push(Boolean(current && canReadMessage(current.member, message, at)));
        }
        return answers;
      },
    },
  };
}
