import { BuildTextUtils, CustomDecorationType, JSONX, TextX, type IDocumentData } from "@univerjs/core";
import { RichTextEditingMutation } from "@univerjs/docs";
import { DEFAULT_DOC_SUBUNIT_ID } from "@univerjs/docs-thread-comment";
import { AddCommentMutation } from "@univerjs/thread-comment";
import type { IChangeset } from "@univerjs/protocol";
import { CollabError } from "@univerjs-pro/collaboration-service";

/** Clients with comment access submit a range, never a document edit. Build its decoration at the same base revision. */
export async function attachDocCommentAnchors(changeset: IChangeset, read: () => Promise<IDocumentData>, ownsThread: (id: string) => Promise<boolean>) {
  let document: IDocumentData | undefined;
  const mutations = [];
  const invalid = () => new CollabError("INVALID_REQUEST", "The comment needs a text range in this document.");
  for (const mutation of changeset.mutations) {
    mutations.push(mutation);
    if (mutation.id !== AddCommentMutation.id) continue;
    let params;
    try { params = JSON.parse(mutation.data); } catch { throw invalid(); }
    if (params?.workspaceDocAnchor !== true) continue;
    const comment = params.comment;
    if (!comment || params.unitId !== changeset.unitID || params.subUnitId !== DEFAULT_DOC_SUBUNIT_ID ||
        comment.unitId !== params.unitId || comment.subUnitId !== params.subUnitId || comment.personId !== changeset.userID ||
        typeof comment.id !== "string" || !comment.id || comment.threadId !== comment.id) throw invalid();
    const { startOffset, endOffset } = comment;
    const segmentId: unknown = comment.segmentId;
    if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) || startOffset < 0 || endOffset <= startOffset ||
        (segmentId !== undefined && typeof segmentId !== "string") || !await ownsThread(comment.id)) throw invalid();
    const snapshot = document ??= await read();
    const story = segmentId ? (["headers", "footers", "notes"] as const).find(key => Object.hasOwn(snapshot[key] ?? {}, segmentId)) : undefined;
    if (segmentId && !story) throw invalid();
    const body = story && segmentId ? snapshot[story]?.[segmentId]?.body : snapshot.body;
    if (!body || endOffset > body.dataStream.length || body.customDecorations?.some(mark => mark.id === comment.id)) throw invalid();
    delete params.workspaceDocAnchor;
    mutations[mutations.length - 1] = { ...mutation, data: JSON.stringify(params) };
    const text = BuildTextUtils.customDecoration.add({ ranges: [{ startOffset, endOffset, collapsed: false }], id: comment.id, type: CustomDecorationType.COMMENT });
    const actions = JSONX.getInstance().editOp(TextX.makeInvertible(text.serialize(), body), story && segmentId ? [story, segmentId, "body"] : ["body"]);
    mutations.push({ id: RichTextEditingMutation.id, data: JSON.stringify({ unitId: params.unitId, segmentId, actions, textRanges: null }) });
  }
  if (mutations.length === changeset.mutations.length) return false;
  changeset.mutations = mutations;
  return true;
}
