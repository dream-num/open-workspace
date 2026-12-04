import { CONVERSATION, MESSAGE } from "@open-workspace/chat-contracts";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { ChatRepository, StoredConversation } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Whether everyone in a space may read each resource (AX2, AGH-010), as the space's agent asks before it says or posts
 * anything in public: its answers (CA2) and its summaries (CA5). Both fail closed.
 */
export function audienceReading(deps: { chat: Pick<Chat, "appAudience">; repository: ChatRepository; audiences(): Audiences | undefined }) {
  const { chat, repository } = deps;
  /**
   * Who is in the space, read once for one answer (design, section 9, "Calling the port"): every candidate source and
   * the check right before posting are asked of this one reading. With the audience service (AX2) the audience is read
   * once and each check reads who is present again, so a change of people fails closed; a space of more than 500 people
   * reads nothing. Without it, a bounded fallback asks each member, for spaces of at most 500 people as well.
   */
  return async function readingOf(workspace: string, conversation: StoredConversation): Promise<(resources: readonly ResourceRef[]) => Promise<boolean[]>> {
    const nothing = async (resources: readonly ResourceRef[]) => resources.map(() => false);
    const audiences = deps.audiences();
    if (audiences) {
      const audience = await audiences.of({ workspace, type: CONVERSATION, id: conversation.id });
      if (!audience || audience.principals.length > AUDIENCE_DEFAULTS.principals) return nothing;
      return async (resources) => resources.length ? (await audiences.readable(audience, resources)).map((verdict) => verdict.readable) : [];
    }
    const members = (await repository.members(workspace, conversation.id)).filter((member) => member.state === "active");
    if (!members.length || members.length > AUDIENCE_DEFAULTS.principals) return nothing;
    const audience = await chat.appAudience(workspace, conversation);
    return async (resources) => {
      const readable: boolean[] = [];
      for (const resource of resources) {
        if (resource.type === "drive.file") readable.push(await audience.readable(resource.id).catch(() => false));
        else if (resource.type === MESSAGE) {
          const message = await repository.message(workspace, resource.id);
          readable.push(Boolean(message && message.conversation === conversation.id && !message.app && !message.notice && !message.removedAt && audience.readsMessage(message.position)));
        } else readable.push(false);
      }
      return readable;
    };
  };
}
