import assert from "node:assert/strict";
import { test } from "node:test";
import { follows, formulasOf, operationsOf, sameFormula } from "./parts-structure.ts";

/*
 * A protected range and its formulas followed through rows and columns put in, taken out and moved (PP1): what only
 * moved is unchanged, and anything said differently is a change.
 */

const rect = (startRow: number, endRow: number, startColumn = 0, endColumn = 1) => ({ startRow, endRow, startColumn, endColumn });
const rows = (kind: "insert-row" | "remove-rows", start: number, end: number) => ({ id: `sheet.mutation.${kind}`, data: JSON.stringify({ subUnitId: "s1", range: rect(start, end, 0, 19) }) });
const moved = (start: number, end: number, to: number) => ({ id: "sheet.mutation.move-rows", data: JSON.stringify({ subUnitId: "s1", sourceRange: rect(start, end, 0, 19), targetRange: rect(to, to + end - start, 0, 19) }) });
const workbook = { sheets: { s1: { id: "s1", name: "Plan" }, s2: { id: "s2", name: "Rates" } } } as never;

test("a protected range grows, shrinks and moves with the rows around it, and in no other way", () => {
  const above = operationsOf([rows("insert-row", 0, 1)] as never);
  assert.equal(follows([rect(4, 6)], [rect(6, 8)], above, "s1"), true, "pushed down by two");
  assert.equal(follows([rect(4, 6)], [rect(4, 6)], above, "s1"), false, "left where its content is not any more");
  assert.equal(follows([rect(4, 6)], [], above, "s1"), false, "taken off");
  const inside = operationsOf([rows("insert-row", 5, 5)] as never);
  assert.equal(follows([rect(4, 6)], [rect(4, 7)], inside, "s1"), true, "grown by the row put into it");
  assert.equal(follows([rect(4, 6)], [rect(4, 9)], inside, "s1"), false, "grown by more");
  assert.equal(follows([rect(4, 6)], [], operationsOf([rows("remove-rows", 3, 8)] as never), "s1"), true, "gone with its rows");
  assert.equal(follows([rect(4, 6)], [rect(4, 5)], [], "s1"), false, "made smaller with nothing moved");
  assert.equal(follows([rect(4, 6)], [rect(6, 8)], above, "s2"), false, "rows of another sheet move nothing here");
  assert.equal(follows([rect(4, 6)], [rect(10, 12)], operationsOf([moved(4, 6, 13)] as never), "s1"), true, "carried with its rows");
  // A block from below moved above it.
  assert.equal(follows([rect(4, 6)], [rect(6, 8)], operationsOf([moved(10, 11, 1)] as never), "s1"), true);
});

test("a formula that says the same of the same cells is unchanged, wherever they went", () => {
  const above = operationsOf([rows("insert-row", 0, 1)] as never);
  const same = (before: string, now: string, operations = above) => sameFormula(before, now, "s1", workbook, operations, workbook);
  assert.equal(same("=SUM(A5:A7)*2", "=SUM(A7:A9)*2"), true);
  assert.equal(same("=SUM(A5:A7)*2", "=SUM(A7:A9)*3"), false, "another number");
  assert.equal(same("=SUM(A5:A7)", "=SUM(A5:A7)"), false, "other cells than before");
  assert.equal(same("=SUM(A5:A7)", "=MAX(A7:A9)"), false, "another function");
  assert.equal(same("=$A$5", "=$A7"), false, "fixed in another way");
  assert.equal(same("=Rates!B2", "=Rates!B2"), true, "another sheet's cells stayed");
  assert.equal(same("=Rates!B2", "=Rates!B4"), false);
  assert.equal(same("=\"A5\"&A5", "=\"A5\"&A7"), true, "text is not a reference");
  const renamed = { sheets: { s1: { id: "s1", name: "Plan" }, s2: { id: "s2", name: "Annual rates" } } } as never;
  assert.equal(sameFormula("=Rates!B2", "='Annual rates'!B2", "s1", workbook, [], renamed), true);
  const out = operationsOf([rows("remove-rows", 4, 4)] as never);
  assert.equal(same("=A5+1", "=#REF!+1", out), true, "its cell is gone");
  assert.equal(same("=A9+1", "=#REF!+1", out), false, "its cell is still there");
});

test("a formula written once for several cells is told for each", () => {
  const of = formulasOf({ 0: { 2: { f: "=A1*$B$1", si: "x" } }, 1: { 2: { si: "x" } }, 2: { 2: { f: "=7" } } });
  assert.deepEqual([of(0, 2), of(1, 2), of(2, 2), of(3, 2)], ["=A1*$B$1", "=A2*$B$1", "=7", undefined]);
});
