import type { ExecutionContext } from "@open-workspace/core/context";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AudienceReader } from "@open-workspace/server-core/audiences";

/*
 * Passages for the audience of a shared place (AX2; requirements-agent-host, AGH-010; docs/design/agent-host.md,
 * section 9). An answer given where others hear or read it rests on passages, so the index says, for one person
 * present, which passages they may read now. It decides nothing itself: each passage is asked of the module that owns
 * its source, with the question every search result is checked with (`readableRevisions`), so a message is readable
 * only to who reads it in Chat at that moment and a file only to who may open it in Drive.
 *
 * A passage of a person's own product, their mail, their calendar, their to-dos and contacts, is found by that
 * product for that person alone and is never in the index: such a passage is readable to no audience (AGH-012).
 */

/** A passage as a source an audience is asked about: `knowledge.passage`, the kind `knowledge.passage.get` reads. */
export const PASSAGE = "knowledge.passage";
export const passageRef = (passage: Pick<KnowledgePassage, "id" | "resource">): ResourceRef => ({ workspace: passage.resource.workspace, type: PASSAGE, id: passage.id });

export function passageReader(
  passages: (workspace: string, ids: string[]) => Promise<KnowledgePassage[]>,
  visible: (context: ExecutionContext, candidates: KnowledgePassage[], additional?: undefined, mode?: "candidate") => Promise<Set<string>>,
  enabled: (workspace: string) => Promise<boolean>,
): AudienceReader {
  return {
    type: PASSAGE,
    async reads(context, resources, mode) {
      const mine = (resource: ResourceRef) => resource.type === PASSAGE && resource.workspace === context.workspace && resource.source === undefined;
      const ids = [...new Set(resources.filter(mine).map((resource) => resource.id))];
      if (!ids.length || !await enabled(context.workspace)) return resources.map(() => false);
      const allowed = await visible(context, await passages(context.workspace, ids), undefined, mode);
      return resources.map((resource) => mine(resource) && allowed.has(resource.id));
    },
  };
}
