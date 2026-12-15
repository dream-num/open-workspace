import assert from "node:assert/strict";
import test from "node:test";
import { CustomDecorationType, getDocsEmptySnapshot, LocaleType } from "@univerjs/core";
import { isDocCommentDecorationMutation } from "@univerjs/docs";
import { docCommentMark, docCommentRange } from "./doc-comment-anchor.ts";

const thread = { id: "root", threadId: "thread" };
const document = () => ({ ...getDocsEmptySnapshot("doc", LocaleType.EN_US), body: { dataStream: "Review these figures\r\n" } });

test("a program marks the selected words with a comment-only Docs change", () => {
  const range = { startOffset: 7, endOffset: 12, segmentId: "", collapsed: false as const };
  const mutation = docCommentMark("doc", thread.id, range, CustomDecorationType.COMMENT);
  assert.equal(isDocCommentDecorationMutation(mutation, { unitId: "doc", documentData: document() }), true);
  assert.equal(isDocCommentDecorationMutation(mutation, { unitId: "other" }), false);
  const outside = docCommentMark("doc", thread.id, { ...range, endOffset: 40 }, CustomDecorationType.COMMENT);
  assert.equal(isDocCommentDecorationMutation(outside, { documentData: document() }), false);
});

test("removing a comment uses the current range in its own segment and leaves other marks alone", () => {
  const other = { startIndex: 0, endIndex: 3, id: "another", type: CustomDecorationType.COMMENT };
  const root = { startIndex: 5, endIndex: 8, id: thread.id, type: CustomDecorationType.COMMENT };
  const data = { ...document(), body: { dataStream: "Main text\r\n", customDecorations: [other] },
    headers: { heading: { headerId: "heading", body: { dataStream: "Team name\r\n", customDecorations: [root] } } } };
  const found = docCommentRange(data, thread);
  assert.ok(found);
  assert.deepEqual(found.range, { startOffset: 5, endOffset: 9, segmentId: "heading", collapsed: false });
  assert.equal(found.body.dataStream.slice(found.range.startOffset, found.range.endOffset), "name");
  const removal = docCommentMark("doc", found.id, found.range, CustomDecorationType.DELETED, found.path);
  assert.equal(isDocCommentDecorationMutation(removal, { unitId: "doc", documentData: data }), true);
  assert.deepEqual(found.path, ["headers", "heading", "body"]);
  assert.equal(docCommentRange({ ...data, headers: {} }, thread), undefined);
});
