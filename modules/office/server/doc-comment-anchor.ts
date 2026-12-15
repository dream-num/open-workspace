import { BuildTextUtils, CustomDecorationType, JSONX, type IDocumentBody, type IDocumentData, type IMutationInfo } from "@univerjs/core";
import { RichTextEditingMutation } from "@univerjs/docs";

interface CommentRange {
  startOffset: number;
  endOffset: number;
  segmentId: string;
  collapsed: false;
}

/** Use the live decoration for the quote and for removal. The original offsets can move as people edit. */
export function docCommentRange(document: IDocumentData, thread: { id: string; threadId: string }) {
  function find(body: IDocumentBody | undefined, segmentId: string, path: string[]) {
    const mark = body?.customDecorations?.find((item) =>
      item.type === CustomDecorationType.COMMENT && (item.id === thread.id || item.id === thread.threadId));
    if (!body || !mark) return;
    const range: CommentRange = { startOffset: mark.startIndex, endOffset: mark.endIndex + 1, segmentId, collapsed: false };
    return { id: mark.id, body, range, path };
  }
  const main = find(document.body, "", ["body"]);
  if (main) return main;
  for (const collection of ["headers", "footers", "notes"] as const) {
    for (const [id, segment] of Object.entries(document[collection] ?? {})) {
      const found = find(segment?.body, id, [collection, id, "body"]);
      if (found) return found;
    }
  }
}

/** The same retained span as Docs. DELETED removes just this decoration, leaving the text in place. */
export function docCommentMark(unitId: string, id: string, range: CommentRange, type: CustomDecorationType.COMMENT | CustomDecorationType.DELETED, path = ["body"]): IMutationInfo {
  const text = BuildTextUtils.customDecoration.add({ ranges: [range], id, type });
  const actions = JSONX.getInstance().editOp(text.serialize(), path);
  return { id: RichTextEditingMutation.id, params: { unitId, segmentId: range.segmentId, actions, textRanges: null } };
}
