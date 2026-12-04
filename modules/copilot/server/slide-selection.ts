import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { slideTitle, slideTextBox, type SlideAction, type ResolvedContext } from "@open-workspace/copilot-contracts";

/** A summary reads the active slide and its notes. Title suggestions can read only its title at the saved revision. */
export function selectedSlide(action: SlideAction, context?: ResolvedContext) {
  const slideId = (context?.selection as { slide?: unknown } | undefined)?.slide;
  const ref = context?.resources[0]?.ref;
  if (context?.providerId !== "office.slide" || context.moduleId !== "office" || context.resources.length !== 1 ||
      ref?.type !== "drive.file" || typeof slideId !== "string" || !slideId) {
    throw new WorkspaceError("forbidden", "Select a readable slide before summarizing it.");
  }
  const title = action === "suggestSlideTitle" ? slideTitle(context) : undefined;
  const box = action === "reviseSlideText" || action === "bulletSlideText" ? slideTextBox(context) : undefined;
  const target = box ?? title;
  if (action !== "summarizeSlide" && (!target || target.workspace !== ref.workspace || target.id !== ref.id || context.resources[0].kind !== "slide" ||
      context.surfaceId !== `slide:${ref.id}` || !context.resources[0].may.edit || context.refused.length)) {
    throw new WorkspaceError("forbidden", "Select an editable saved slide text before requesting wording.");
  }
  const input: Record<string, unknown> = { id: ref.id, slideId, ...(title && { titleRevision: title.revision }),
    ...(box && { element: box.element, expectedRevision: box.revision }) };
  const matches = (given: Record<string, unknown>) => Object.keys(given).length === Object.keys(input).length &&
    Object.entries(input).every(([key, value]) => given[key] === value);
  const source = context.contentRefs.find(entry => entry.capability === "office.slide.read" &&
    entry.resource.workspace === ref.workspace && entry.resource.type === ref.type && entry.resource.id === ref.id && matches(entry.input));
  if (!source) throw new WorkspaceError("forbidden", "The selected slide is no longer available.");
  context.selection = { slide: slideId, ...(box && { element: box.element }) };
  context.viewState = {};
  context.contentRefs = [{ ...source, description: box ? "The selected text box" : title ? "The saved slide title" : "The selected slide and its speaker notes", input }];
  return {
    omitReadSummary: Boolean(box),
    allows(entry: CatalogEntry) { return entry.id === "office.slide.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.slide.read" || !matches(given)) throw new WorkspaceError("forbidden", "This action can read only the selected slide text.");
      return input;
    },
  };
}
