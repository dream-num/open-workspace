import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResolvedContext } from "@open-workspace/copilot-contracts";

/** Give the model the selected native slide, including its notes, without disclosing the rest of the deck. */
export function selectedSlide(context?: ResolvedContext) {
  const slideId = (context?.selection as { slide?: unknown } | undefined)?.slide;
  const ref = context?.resources[0]?.ref;
  if (context?.providerId !== "office.slide" || context.moduleId !== "office" || context.resources.length !== 1 ||
      ref?.type !== "drive.file" || typeof slideId !== "string" || !slideId) {
    throw new WorkspaceError("forbidden", "Select a readable slide before summarizing it.");
  }
  const source = context.contentRefs.find(entry => entry.capability === "office.slide.read" &&
    entry.resource.workspace === ref.workspace && entry.resource.type === ref.type && entry.resource.id === ref.id &&
    entry.input.id === ref.id && entry.input.slideId === slideId);
  if (!source) throw new WorkspaceError("forbidden", "The selected slide is no longer available.");
  const input = { id: ref.id, slideId };
  context.selection = { slide: slideId };
  context.viewState = {};
  context.contentRefs = [{ ...source, description: "The selected slide and its speaker notes", input }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.slide.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.slide.read" || given.id !== ref.id || given.slideId !== slideId) {
        throw new WorkspaceError("forbidden", "This action can read only the selected slide.");
      }
      return input;
    },
  };
}
