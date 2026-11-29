import type { Nullable } from "@univerjs/core";
import { capability, providerId, type EditorSurface } from "@open-workspace/client-core/surface";

export function documentSurface(
  kind: "doc" | "smartdoc", id: string, range: Nullable<{ startOffset: number; endOffset: number; segmentId?: string }>,
  savedUnitRevision: number | undefined, beforeParagraph?: string,
): EditorSurface {
  const provider = providerId("office", kind);
  if (!range || range.startOffset === range.endOffset) {
    return { providerId: provider, ...(beforeParagraph && { viewState: { beforeParagraph } }), contentRefs: [
      capability("office.doc.read", { id }, "The text of the open document"),
      ...(savedUnitRevision !== undefined && !range?.segmentId ? [capability("office.doc.read", { id, summaryRevision: savedUnitRevision }, "The document body without its previous summary")] : []),
    ] };
  }
  const selection = { start: range.startOffset, end: range.endOffset, ...(range.segmentId ? { segment: range.segmentId } : {}) };
  const contentRefs = savedUnitRevision === undefined ? [] : [
    capability("office.doc.read", { id, range: { ...selection, revision: savedUnitRevision } }, "The selected document text"),
  ];
  return { providerId: provider, selection, contentRefs };
}
