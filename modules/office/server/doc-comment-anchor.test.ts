import assert from "node:assert/strict";
import test from "node:test";
import { getDocsEmptySnapshot, LocaleType } from "@univerjs/core";
import { UniverType, type IChangeset } from "@univerjs/protocol";
import * as sdk from "@univerjs-pro/collaboration-service";
import { attachDocCommentAnchors } from "./doc-comment-anchor.ts";

function submission(startOffset: number, endOffset: number, segmentId?: string): IChangeset {
  const unitId = "doc";
  const subUnitId = "default_doc";
  const comment = { unitId, subUnitId, id: "thread", threadId: "thread", personId: "grace", startOffset, endOffset, segmentId };
  return {
    userID: "grace", memberID: "review", unitID: unitId, type: UniverType.UNIVER_DOC, baseRev: 1, revision: 2,
    mutations: [{ id: "thread-comment.mutation.add-comment", data: JSON.stringify({ unitId, subUnitId, deriveDocumentCommentAnchor: true, comment }) }],
  };
}

const read = async () => ({ ...getDocsEmptySnapshot("doc", LocaleType.EN_US), body: { dataStream: "Review these figures\r\n" } });

const source = {
  userID: "grace",
  readDocument: read,
  ownsRootComment: async (unit: string, thread: string, root: string, user: string) =>
    unit === "doc" && thread === "thread" && root === thread && user === "grace",
};
const supported = "materializeDocCommentAnchors" in sdk;
const paired = { skip: !supported && "Requires the paired collaboration SDK" };

test("unsupported range requests fail before a detached comment can be committed", { skip: supported }, async () => {
  await assert.rejects(attachDocCommentAnchors(submission(0, 3), source), /does not support/);
});

test("a pre-upgrade tab uses the same SDK authorization", paired, async () => {
  const change = submission(0, 3);
  change.mutations[0].data = change.mutations[0].data.replace("deriveDocumentCommentAnchor", "workspaceDocAnchor");
  await assert.rejects(attachDocCommentAnchors(change, { ...source, userID: "someone-else" }));
  assert.equal(change.mutations.length, 1);
});

test("a reviewer's text range produces only a retained span with its comment decoration", paired, async () => {
  const changeset = submission(7, 12);
  assert.equal(await attachDocCommentAnchors(changeset, source), true);
  assert.equal(await attachDocCommentAnchors(changeset, source), false);
  const [, anchor] = changeset.mutations;
  assert.equal(anchor.id, "doc.mutation.rich-text-editing");
  assert.deepEqual(JSON.parse(anchor.data).actions, ["body", { et: "text-x", e: [
    { t: "r", len: 7 }, { t: "r", len: 5, oldBody: { dataStream: "", customDecorations: [] }, body: { dataStream: "", customDecorations: [{ id: "thread", type: 0, startIndex: 0, endIndex: 4 }] } },
  ] }]);
});

test("out-of-document comment ranges are refused before appending an anchor", paired, async () => {
  for (const [start, end] of [[1, 1], [-1, 2], [1, 40]]) {
    const changeset = submission(start, end);
    await assert.rejects(attachDocCommentAnchors(changeset, source), /Invalid document comment anchor/);
    assert.equal(changeset.mutations.length, 1);
  }
});

test("a decoration requires a stored thread owned by the caller", paired, async () => {
  const changeset = submission(0, 3);
  await assert.rejects(attachDocCommentAnchors(changeset, { ...source, ownsRootComment: async () => false }), /owned root comment/);
  assert.equal(changeset.mutations.length, 1);
});

test("an anchor in a header uses that story's offsets and leaves the main body alone", paired, async () => {
  const changeset = submission(0, 4, "heading");
  const document = { ...await read(), headers: { heading: { headerId: "heading", body: { dataStream: "Name\r\n" } } } };
  await attachDocCommentAnchors(changeset, { ...source, readDocument: async () => document });
  assert.deepEqual(JSON.parse(changeset.mutations[1].data).actions.slice(0, 3), ["headers", "heading", "body"]);
});
