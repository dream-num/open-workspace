import { createHash } from "node:crypto";
import { CONVERSATION, MESSAGE } from "@open-workspace/chat-contracts";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { ChatRepository, StoredConversation } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Whether everyone in a space may read each resource now (AX2, AGH-010), with the revision of who was there: the
 * audience service where it is installed, each member asked otherwise. Either fails closed. A message counts only
 * where it is a member's own message of this space, not removed, and every member's history reaches it (CHAT-004).
 * What the space's agent says or posts in public is cut by it: its answers (CA2) and its summaries (CA5).
 */
export function everyoneReader(deps: { chat: Pick<Chat, "appAudience">; repository: ChatRepository; audiences(): Audiences | undefined }) {
  return async function everyoneReads(workspace: string, conversation: StoredConversation, resources: ResourceRef[]) {
    const audiences = deps.audiences();
    if (audiences) {
      const audience = await audiences.of({ workspace, type: CONVERSATION, id: conversation.id });
      if (!audience) return { revision: "", readable: resources.map(() => false) };
      const verdicts = resources.length ? await audiences.readable(audience, resources) : [];
      return { revision: audience.revision, readable: verdicts.map((verdict) => verdict.readable) };
    }
    const members = (await deps.repository.members(workspace, conversation.id)).filter((member) => member.state === "active");
    const revision = createHash("sha256").update(JSON.stringify(members.map((member) => [member.user, member.firstPosition]).sort())).digest("hex");
    const audience = await deps.chat.appAudience(workspace, conversation);
    const readable: boolean[] = [];
    for (const resource of resources) {
      if (resource.type === "drive.file") readable.push(await audience.readable(resource.id));
      else if (resource.type === MESSAGE) {
        const message = await deps.repository.message(workspace, resource.id);
        readable.push(Boolean(message && message.conversation === conversation.id && !message.app && !message.notice && !message.removedAt && audience.readsMessage(message.position)));
      } else readable.push(false);
    }
    return { revision, readable };
  };
}
