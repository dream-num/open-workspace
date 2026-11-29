import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { documentPassage, driveDocument, hasDriveDocuments, inlineDocument, matchesPassage, type ResolvedContext } from "@open-workspace/copilot-contracts";

export function selectedDocument(context?: ResolvedContext, proofreading = false) {
  const passage = documentPassage(context);
  if (!passage || context?.resources.length !== 1 || context.resources[0].ref.id !== passage.id || context.resources[0].ref.workspace !== passage.workspace) {
    throw new WorkspaceError("forbidden", "Select a saved passage before using this action.");
  }
  if (proofreading) {
    const target = context.resources[0];
    if (!target.may.edit || context.refused.length || (target.kind !== "doc" && target.kind !== "smartdoc") ||
        context.providerId !== "office." + target.kind || context.surfaceId !== target.kind + ":" + passage.id) {
      throw new WorkspaceError("forbidden", "Select an editable saved passage to proofread.");
    }
    const { start, end, segment } = passage.range;
    context.selection = { start, end, ...(segment && { segment }) };
    context.viewState = undefined;
    context.contentRefs = [{ resource: target.ref, capability: "office.doc.read", input: { id: passage.id, range: passage.range }, description: "The selected saved passage" }];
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

/** Read the complete set of native documents explicitly chosen in Drive or in the editor. */
export function referencedDocuments(context?: ResolvedContext) {
  const main = context?.resources[0];
  const editor = main && context.moduleId === "office" && context.surfaceId === main.kind + ":" + main.ref.id && context.providerId === "office." + main.kind;
  if (!context || (!editor && !hasDriveDocuments(context)) || context.resources.length < 2 || context.refused.length ||
      context.resources.some(({ ref, kind }) => ref.type !== "drive.file" || (kind !== "doc" && kind !== "smartdoc"))) {
    throw new WorkspaceError("forbidden", "Select readable native documents from the same workspace.");
  }
  const ids = new Set(context.resources.map(({ ref }) => ref.id));
  if (ids.size !== context.resources.length) throw new WorkspaceError("invalid_input", "Select each source document once.");
  context.selection = undefined;
  context.viewState = undefined;
  context.contentRefs = context.resources.map(({ ref }) => ({ resource: ref, capability: "office.doc.read", input: { id: ref.id }, description: "A selected source document" }));
  let supplied = 0;
  return {
    captureDocument(output: unknown, perSource: number) {
      if (typeof output !== "string") return { text: "A selected document could not be read.", isError: true, incompleteSource: true as const };
      const text = JSON.stringify(output);
      supplied += text.length;
      if (supplied > ids.size * perSource) return { text: "The selected documents are too long to read together in full. Choose shorter sources.", isError: true, incompleteSource: true as const };
      return { text, isError: false };
    },
    allows(entry: CatalogEntry) { return entry.id === "office.doc.read"; },
    check(capability: string, given: Record<string, unknown>) {
      if (capability !== "office.doc.read" || typeof given.id !== "string" || !ids.has(given.id) || Object.keys(given).length !== 1) {
        throw new WorkspaceError("forbidden", "Only the selected documents can be read for this question.");
      }
      return { id: given.id };
    },
  };
}

/** Editor placement state and its exclusion read belong only to an explicitly requested inline summary. */
export function ordinaryDocumentContext(context?: ResolvedContext) {
  if (context?.moduleId !== "office" || (context.providerId !== "office.doc" && context.providerId !== "office.smartdoc")) return;
  context.contentRefs = context.contentRefs.filter(ref => ref.capability !== "office.doc.read" || ref.input.summaryRevision === undefined);
  if (context.viewState && typeof context.viewState === "object" && "inlineSummary" in context.viewState) {
    const { inlineSummary: _summary, ...rest } = context.viewState;
    context.viewState = Object.keys(rest).length ? rest : undefined;
  }
}

/** Only the acknowledged main body is eligible. Office omits the previously accepted native paragraph. */
export function selectedInlineDocument(context?: ResolvedContext) {
  const target = inlineDocument(context), file = context?.resources[0];
  if (!context || !target || !file?.may.edit || context.resources.length !== 1 || context.refused.length ||
      file.ref.workspace !== target.workspace || file.ref.id !== target.id || context.providerId !== "office." + file.kind ||
      context.surfaceId !== file.kind + ":" + file.ref.id) throw new WorkspaceError("forbidden", "Open an editable saved document to insert or refresh its summary.");
  const input = { id: target.id, summaryRevision: target.revision };
  context.selection = undefined;
  context.viewState = undefined;
  context.contentRefs = [{ resource: file.ref, capability: "office.doc.read", input, description: "The current document body, excluding the accepted summary" }];
  return {
    allows(entry: CatalogEntry) { return entry.id === "office.doc.read"; },
    check(capability: string, given: Record<string, unknown>) {
      if (capability !== "office.doc.read" || given.id !== target.id || given.summaryRevision !== target.revision || Object.keys(given).length !== 2)
        throw new WorkspaceError("forbidden", "Only this saved document body may be read.");
      return input;
    },
    captureDocument(output: unknown, limit: number) {
      const text = JSON.stringify(output);
      if (typeof output !== "string" || text.length > limit) return { text: "The complete document body exceeds the reading allowance.", isError: true, incompleteSource: true as const };
      return { text, isError: false };
    },
  };
}
