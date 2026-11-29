import assert from "node:assert/strict";
import { test } from "node:test";
import { documentSurface } from "./doc-surface.ts";

test("a local or unsaved selection has no remote passage reference until a native unit acknowledges it", () => {
  const range = { startOffset: 2, endOffset: 7, segmentId: "heading" };
  const selection = { start: 2, end: 7, segment: "heading" };
  assert.deepEqual(documentSurface("doc", "notes", range, undefined), { providerId: "office.doc", selection, contentRefs: [] });
  const acknowledged = documentSurface("smartdoc", "notes", range, 3);
  assert.deepEqual(acknowledged.contentRefs?.map(ref => ref.input), [{ id: "notes", range: { ...selection, revision: 3 } }]);
  const cursor = documentSurface("doc", "notes", { startOffset: 2, endOffset: 2 }, 3);
  assert.deepEqual(cursor.contentRefs?.map(ref => ref.input), [{ id: "notes" }]);
  assert.deepEqual(cursor.viewState, { inlineSummary: { revision: 3 } });
});
