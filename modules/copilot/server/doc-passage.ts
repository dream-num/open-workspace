import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { documentPassage, driveDocument, matchesPassage, type ResolvedContext } from "@open-workspace/copilot-contracts";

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

export function selectedDriveDocument(context?: ResolvedContext) {
  const ref = driveDocument(context);
  if (!ref || !context) throw new WorkspaceError("forbidden", "Select a readable document in Drive before summarizing it.");
  const input = { id: ref.id };
  context.selection = undefined;
  context.viewState = undefined;
  context.contentRefs = [{ resource: ref, capability: "office.doc.read", input, description: "The selected document in Drive" }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.doc.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.doc.read" || given.id !== ref.id || Object.keys(given).length !== 1) {
        throw new WorkspaceError("forbidden", "Only the selected Drive document can be read for this action.");
      }
      return input;
    },
  };
}
