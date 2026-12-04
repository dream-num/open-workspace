import type { Nullable } from "@univerjs/core";
import { capability, providerId, type EditorSurface } from "@open-workspace/client-core/surface";

export function documentSurface(
  kind: "doc" | "smartdoc", id: string, range: Nullable<{ startOffset: number; endOffset: number; segmentId?: string }>,
  savedUnitRevision: number | undefined, beforeParagraph?: string, collaborative?: boolean,
): EditorSurface {
  const provider = providerId("office", kind);
  // The saved collaboration state a drafted document is placed at (BP19): saved revision (with optional cursor),
  // unsaved while edits are still settling, or standalone when not on the collaboration service.
  const document = collaborative === undefined ? undefined
    : collaborative
      ? savedUnitRevision !== undefined
        ? { revision: savedUnitRevision, ...(!range?.segmentId && beforeParagraph ? { beforeParagraph } : {}) }
        : { unsaved: true }
      : { standalone: true };
  if (!range || range.startOffset === range.endOffset) {
    const viewState = {
      ...(savedUnitRevision !== undefined && !range?.segmentId && { inlineSummary: {
        revision: savedUnitRevision, ...(beforeParagraph && { beforeParagraph }),
      } }),
      ...(document && { document }),
    };
    return { providerId: provider, contentRefs: [capability("office.doc.read", { id }, "The text of the open document")],
      ...(Object.keys(viewState).length > 0 && { viewState }),
    };
  }
  const selection = { start: range.startOffset, end: range.endOffset, ...(range.segmentId ? { segment: range.segmentId } : {}) };
  const contentRefs = savedUnitRevision === undefined ? [] : [
    capability("office.doc.read", { id, range: { ...selection, revision: savedUnitRevision } }, "The selected document text"),
  ];
  return { providerId: provider, selection, contentRefs, ...(document && { viewState: { document } }) };
}
