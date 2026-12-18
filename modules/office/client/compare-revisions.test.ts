import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonInput } from "./compare-revisions.ts";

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
  const latest = sheet(8, 150);
  const result = comparisonInput(pair, linked, latest);
  assert.equal(result?.left.unitData, linked.snapshot);
  assert.equal(result?.right.unitData, latest.snapshot);
});

test("a substituted revision, file or editor cannot stand in for either side", () => {
  const linked = sheet(3, 120);
  const later = sheet(8, 150);
  assert.equal(comparisonInput(pair, later, later), undefined);
  assert.equal(comparisonInput(pair, linked, sheet(9, 150)), undefined);
  assert.equal(comparisonInput(pair, { ...linked, fileId: "other" }, later), undefined);
  assert.equal(comparisonInput(pair, linked, { ...later, kind: "doc" }), undefined);
});

test("missing snapshots and unsupported file kinds are distinct from unchanged content", () => {
  for (const snapshot of [undefined, null, {}, { sheets: null }, { sheets: [] }]) {
    assert.equal(comparisonInput(pair, { ...sheet(3, 120), snapshot }, sheet(8, 120)), undefined);
  }
  const before = doc("doc", 3, "");
  const after = doc("doc", 8, "");
  assert.ok(comparisonInput({ ...pair, kind: "doc" }, before, after));
  assert.equal(comparisonInput({ ...pair, kind: "doc" }, before, { ...after, snapshot: { body: {} } }), undefined);
  assert.equal(comparisonInput({ ...pair, kind: "slide" }, doc("slide", 3, ""), doc("slide", 8, "")), undefined);
});

test("each native comparison checks the corresponding unit shape", () => {
  for (const [kind, snapshot] of Object.entries({
    doc: { body: { dataStream: "Text" } }, smartdoc: { body: { dataStream: "Text" } },
    board: { pages: {} }, slide: { slides: {} }, base: { tables: {} }, sheet: { sheets: {} },
  })) {
    const before = { ...sheet(3, 0), kind, snapshot };
    const after = { ...before, nativeRevision: 8 };
    assert.ok(comparisonInput({ ...pair, kind }, before, after));
    assert.equal(comparisonInput({ ...pair, kind }, before, { ...after, snapshot: {} }), undefined);
  }
});
