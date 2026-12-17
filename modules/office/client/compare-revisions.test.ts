import assert from "node:assert/strict";
import { test } from "node:test";
import { compareRevisions, comparisonPreviewSize } from "./compare-revisions.ts";

const pair = { fileId: "quote", kind: "sheet", left: 3, right: 8 };
const sheet = (nativeRevision: number, value: number) => ({
  fileId: pair.fileId,
  kind: pair.kind,
  nativeRevision,
  snapshot: { sheets: { s1: { name: "Quote", cellData: { 6: { 1: { v: value } } } } } },
});
const doc = (kind: string, nativeRevision: number, dataStream: string) => ({
  fileId: pair.fileId, kind, nativeRevision, snapshot: { body: { dataStream } },
});

test("a linked revision and a later one show cell changes in the requested order", () => {
  const linked = sheet(3, 120);
  assert.deepEqual(compareRevisions(pair, linked, sheet(8, 150)), [
    { place: "Quote!B7", theirs: "120", mine: "150" },
  ]);
  assert.deepEqual(compareRevisions(pair, linked, sheet(8, 120)), []);
});

test("a substituted revision, file or editor cannot stand in for either side", () => {
  const linked = sheet(3, 120);
  const later = sheet(8, 150);
  assert.equal(compareRevisions(pair, later, later), undefined);
  assert.equal(compareRevisions(pair, linked, sheet(9, 150)), undefined);
  assert.equal(compareRevisions(pair, { ...linked, fileId: "other" }, later), undefined);
  assert.equal(compareRevisions(pair, linked, { ...later, kind: "doc" }), undefined);
});

test("missing snapshots and unsupported file kinds are distinct from unchanged content", () => {
  for (const snapshot of [undefined, null, {}, { sheets: null }, { sheets: [] }]) {
    assert.equal(compareRevisions(pair, { ...sheet(3, 120), snapshot }, sheet(8, 120)), undefined);
  }
  const before = doc("doc", 3, "");
  const after = doc("doc", 8, "");
  assert.deepEqual(compareRevisions({ ...pair, kind: "doc" }, before, after), []);
  assert.equal(compareRevisions({ ...pair, kind: "doc" }, before, { ...after, snapshot: { body: {} } }), undefined);
  assert.equal(compareRevisions({ ...pair, kind: "slide" }, doc("slide", 3, ""), doc("slide", 8, "")), undefined);
});

test("documents and smart documents show paragraph changes", () => {
  for (const kind of ["doc", "smartdoc"]) {
    const before = doc(kind, 3, "Terms\rOne year\r\n");
    const after = doc(kind, 8, "Terms\rTwo years\r\n");
    assert.deepEqual(compareRevisions({ ...pair, kind }, before, after), [
      { place: "\u00b6 2", theirs: "One year", mine: "Two years" },
    ]);
  }
});

test("the preview keeps one extra difference to signal truncation", () => {
  const text = Array.from({ length: comparisonPreviewSize + 4 }, (_, index) => String(index)).join("\r");
  const changes = compareRevisions({ ...pair, kind: "doc" }, doc("doc", 3, ""), doc("doc", 8, text));
  assert.equal(changes?.length, comparisonPreviewSize + 1);
});
