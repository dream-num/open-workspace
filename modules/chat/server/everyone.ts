import { CONVERSATION } from "@open-workspace/chat-contracts";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { StoredConversation } from "./repository.ts";

/*
 * Whether everyone in a space may read each resource (AX2, AGH-010), as the space's agent asks before it says or posts
 * anything in public: its answers (CA2) and its summaries (CA5). Both fail closed.
 */
export function audienceReading(deps: { audiences(): Audiences | undefined }) {
  /**
   * Who is in the space, read once for one answer or summary (design, section 9, "Calling the port"): every candidate
   * source and the check right before posting are asked of this one reading. The audience is read once and each check
   * reads who is present again, so a change of people fails closed; a space of more than 500 people reads nothing. The
   * authorization module always provides the audience service; where it is not there, nothing is readable.
   *
   * Each `readable` call caps its check at `AUDIENCE_DEFAULTS.candidates` (40) resources, so larger sets are checked in
   * slices of that size against the same audience object, keeping its membership revision pinned across every slice.
   */
  return async function readingOf(workspace: string, conversation: StoredConversation): Promise<(resources: readonly ResourceRef[]) => Promise<boolean[]>> {
    const nothing = async (resources: readonly ResourceRef[]) => resources.map(() => false);
    const audiences = deps.audiences();
    if (!audiences) return nothing;
    const audience = await audiences.of({ workspace, type: CONVERSATION, id: conversation.id });
    if (!audience || audience.principals.length > AUDIENCE_DEFAULTS.principals) return nothing;
    return async (resources) => {
      if (!resources.length) return [];
      const readable: boolean[] = [];
      for (let at = 0; at < resources.length; at += AUDIENCE_DEFAULTS.candidates) {
        const verdicts = await audiences.readable(audience, resources.slice(at, at + AUDIENCE_DEFAULTS.candidates));
        for (const verdict of verdicts) readable.push(verdict.readable);
      }
      return readable;
    };
  };
}
