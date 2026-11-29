import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResolvedContext, SheetAction } from "@open-workspace/copilot-contracts";

/** Give the model only the checked native selection and the matching read operation. */
export function selectedSheet(action: SheetAction, context?: ResolvedContext) {
  const selected = context?.selection as { sheet?: unknown; sheetId?: unknown; range?: unknown } | undefined;
  const sheet = selected?.sheet;
  const sheetId = selected?.sheetId;
  const range = action === "explainSelection" ? selected?.range : undefined;
  const ref = context?.resources[0]?.ref;
  if (context?.providerId !== "office.sheet" || context.moduleId !== "office" || context.resources.length !== 1 ||
      ref?.type !== "drive.file" || typeof sheet !== "string" || !sheet.trim() || typeof sheetId !== "string" || !sheetId ||
      (action === "explainSelection" && (typeof range !== "string" || !range.trim()))) {
    throw new WorkspaceError("forbidden", "Select cells on a readable worksheet before using this action.");
  }
  const source = context.contentRefs.find(source => source.capability === "office.sheet.read" && source.resource.workspace === ref.workspace &&
    source.resource.id === ref.id && source.resource.type === ref.type && source.input.id === ref.id && source.input.sheet === sheet && source.input.sheetId === sheetId && source.input.range === range);
  if (!source) throw new WorkspaceError("forbidden", "The worksheet selection is no longer available.");
  const input = { id: ref.id, sheet, sheetId, ...(typeof range === "string" && { range }), includeSheets: false };
  context.selection = { sheet, sheetId, ...(typeof range === "string" && { range }) };
  context.viewState = { activeSheet: sheet };
  context.contentRefs = [{ ...source, description: range ? "The selected cells" : "The active worksheet", input }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.sheet.read"; },
    check(id: string, given: Record<string, unknown>) {
      if (id !== "office.sheet.read" || given.id !== ref.id || given.sheet !== sheet || given.range !== range ||
          (given.sheetId !== undefined && given.sheetId !== sheetId) || given.includeSheets === true) {
        throw new WorkspaceError("forbidden", "This action can read only its selected worksheet or cell range.");
      }
      return input;
    },
  };
}
