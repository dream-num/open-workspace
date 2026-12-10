import assert from "node:assert/strict";
import test from "node:test";
import { getDocsEmptySnapshot, LocaleType } from "@univerjs/core";
import { UniverType, type IChangeset } from "@univerjs/protocol";
import { attachDocCommentAnchors } from "./doc-comment-anchor.ts";

function submission(startOffset: number, endOffset: number, segmentId?: string): IChangeset {
  const unitId = "doc";
  const subUnitId = "default_doc";
  const comment = { unitId, subUnitId, id: "thread", threadId: "thread", personId: "grace", startOffset, endOffset, segmentId };
  return {
    userID: "grace", memberID: "review", unitID: unitId, type: UniverType.UNIVER_DOC, baseRev: 1, revision: 2,
    mutations: [{ id: "thread-comment.mutation.add-comment", data: JSON.stringify({ unitId, subUnitId, workspaceDocAnchor: true, comment }) }],
  };
}

const ownsThread = async (id: string) => id === "thread";
const read = async () => ({ ...getDocsEmptySnapshot("doc", LocaleType.EN_US), body: { dataStream: "Review these figures\r\n" } });

test("a reviewer's text range produces only a retained span with its comment decoration", async () => {
  const changeset = submission(7, 12);
  assert.equal(await attachDocCommentAnchors(changeset, read, ownsThread), true);
  assert.equal(await attachDocCommentAnchors(changeset, read, ownsThread), false);
  const [, anchor] = changeset.mutations;
  assert.equal(anchor.id, "doc.mutation.rich-text-editing");
  assert.deepEqual(JSON.parse(anchor.data).actions, ["body", { et: "text-x", e: [
    { t: "r", len: 7 }, { t: "r", len: 5, oldBody: { dataStream: "", customDecorations: [] }, body: { dataStream: "", customDecorations: [{ id: "thread", type: 0, startIndex: 0, endIndex: 4 }] } },
  ] }]);
});

test("out-of-document comment ranges are refused before appending an anchor", async () => {
  for (const [start, end] of [[1, 1], [-1, 2], [1, 40]]) {
    const changeset = submission(start, end);
    await assert.rejects(attachDocCommentAnchors(changeset, read, ownsThread), /text range/);
    assert.equal(changeset.mutations.length, 1);
  }
});

test("a decoration requires a stored thread owned by the caller", async () => {
  const changeset = submission(0, 3);
  await assert.rejects(attachDocCommentAnchors(changeset, read, async () => false), /text range/);
  assert.equal(changeset.mutations.length, 1);
});

test("an anchor in a header uses that story's offsets and leaves the main body alone", async () => {
  const changeset = submission(0, 4, "heading");
  const document = { ...await read(), headers: { heading: { headerId: "heading", body: { dataStream: "Name\r\n" } } } };
  await attachDocCommentAnchors(changeset, async () => document, ownsThread);
  assert.deepEqual(JSON.parse(changeset.mutations[1].data).actions.slice(0, 3), ["headers", "heading", "body"]);
});
