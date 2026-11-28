import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { documentPassage, matchesPassage, type ResolvedContext } from "@open-workspace/copilot-contracts";

export function selectedDocument(context?: ResolvedContext) {
  const passage = documentPassage(context);
  if (!passage || context?.resources.length !== 1 || context.resources[0].ref.id !== passage.id || context.resources[0].ref.workspace !== passage.workspace) {
    throw new WorkspaceError("forbidden", "Select a saved passage before using this action.");
  }
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.doc.read"; },
    check(id: string, input: Record<string, unknown>) {
      if (id !== "office.doc.read" || !matchesPassage(passage, input)) {
        throw new WorkspaceError("forbidden", "Only the selected document passage can be read for this action.");
      }
      return { id: passage.id, range: passage.range };
    },
  };
}
