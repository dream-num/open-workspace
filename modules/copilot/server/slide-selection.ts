import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { slideTitle, type SlideAction, type ResolvedContext } from "@open-workspace/copilot-contracts";

/** A summary reads the active slide and its notes. Title suggestions can read only its title at the saved revision. */
export function selectedSlide(action: SlideAction, context?: ResolvedContext) {
  const slideId = (context?.selection as { slide?: unknown } | undefined)?.slide;
  const ref = context?.resources[0]?.ref;
  if (context?.providerId !== "office.slide" || context.moduleId !== "office" || context.resources.length !== 1 ||
      ref?.type !== "drive.file" || typeof slideId !== "string" || !slideId) {
    throw new WorkspaceError("forbidden", "Select a readable slide before summarizing it.");
  }
  const title = action === "suggestSlideTitle" ? slideTitle(context) : undefined;
  if (action === "suggestSlideTitle" && (!title || title.workspace !== ref.workspace || title.id !== ref.id || context.resources[0].kind !== "slide" ||
      context.surfaceId !== `slide:${ref.id}` || !context.resources[0].may.edit || context.refused.length)) {
    throw new WorkspaceError("forbidden", "Select an editable saved slide title before requesting wording.");
  }
  const source = context.contentRefs.find(entry => entry.capability === "office.slide.read" &&
    entry.resource.workspace === ref.workspace && entry.resource.type === ref.type && entry.resource.id === ref.id &&
    entry.input.id === ref.id && entry.input.slideId === slideId && entry.input.titleRevision === title?.revision);
  if (!source) throw new WorkspaceError("forbidden", "The selected slide is no longer available.");
  const input = { id: ref.id, slideId, ...(title && { titleRevision: title.revision }) };
  context.selection = { slide: slideId };
  context.viewState = {};
  context.contentRefs = [{ ...source, description: title ? "The saved slide title" : "The selected slide and its speaker notes", input }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.slide.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.slide.read" || given.id !== ref.id || given.slideId !== slideId || given.titleRevision !== title?.revision || Object.keys(given).length !== Object.keys(input).length) {
        throw new WorkspaceError("forbidden", "This action can read only the selected slide.");
      }
      return input;
    },
  };
}
