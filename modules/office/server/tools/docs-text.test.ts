import assert from "node:assert/strict";
import { test } from "node:test";
import { selectedText } from "./docs.ts";

test("a selection reads the addressed header or footer and keeps its own whitespace", () => {
  const doc = { body: { dataStream: "private body" }, headers: { first: { body: { dataStream: " header " } } }, footers: { last: { body: { dataStream: " footer " } } } };
  const range = { start: 0, end: 8, revision: 1 };
  assert.equal(selectedText(doc, { ...range, segment: "first" }), " header ");
  assert.equal(selectedText(doc, { ...range, segment: "last" }), " footer ");
  assert.throws(() => selectedText(doc, { ...range, segment: "unknown" }), /outside the document segment/);
});
