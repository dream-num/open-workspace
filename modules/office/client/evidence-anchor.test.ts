import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor } from "@open-workspace/core/anchors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { buildOfficeCommentEvidenceTarget } from "./evidence-anchor.ts";

test("Office comment target builds canonical comment PinnedAnchor with quote", () => {
  const target = buildOfficeCommentEvidenceTarget({
    workspace: "default",
    fileId: "file-sheet-1",
    subUnitId: "sheet-01",
    threadId: "thread-7",
    commentId: "comment-9",
    text: "85% is fine for this order only, paid annually in advance.",
  });

  assert.equal(isPinnedAnchor(target), true);
  assert.equal(target.revision, undefined, "the server pins the comment independently of its file revision");
  assert.equal(target.resource.type, FILE_RESOURCE_TYPE);
  assert.equal(target.resource.id, "file-sheet-1");
  assert.equal(target.anchor.kind, "comment");
  if (target.anchor.kind !== "comment") throw new Error("Expected comment anchor");
  assert.equal(target.anchor.subUnitId, "sheet-01");
  assert.equal(target.anchor.threadId, "thread-7");
  assert.equal(target.anchor.commentId, "comment-9");
  assert.equal(target.anchor.quote?.exact, "85% is fine for this order only, paid annually in advance.");
});
