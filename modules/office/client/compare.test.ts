import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSelectiveSnapshot, columnName, comparisonOf } from "./compare.ts";

/* A draft kept on a conflict is compared with the file before the person chooses what to keep (EN1, ENT-001). */
const book = (cells: Record<number, Record<number, object>>, name = "Sheet1") => ({ sheetOrder: ["s1"], sheets: { s1: { id: "s1", name, cellData: cells } } });

test("columns are named as a spreadsheet names them", () => {
  assert.deepEqual([0, 1, 25, 26, 27, 51, 52, 701, 702].map(columnName), ["A", "B", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"]);
});

test("a sheet's draft differs from the file by cell, with formulas and rich text shown as a person reads them", () => {
  const compare = comparisonOf("sheet")!;
  const theirs = book({ 0: { 0: { v: "Theirs" }, 1: { v: 1 } }, 2: { 0: { v: 3, f: "=A1+2" } } });
  const mine = book({ 0: { 0: { v: "Theirs" }, 1: { v: 2 } }, 2: { 0: { v: 4, f: "=A1+3" }, 27: { p: { body: { dataStream: "Mine\r\n" } } } } });
  assert.deepEqual(compare(theirs, mine, 10), [
    { place: "Sheet1!B1", theirs: "1", mine: "2" },
    { place: "Sheet1!A3", theirs: "=A1+2", mine: "=A1+3" },
    { place: "Sheet1!AB3", theirs: "", mine: "Mine" },
  ]);
  assert.equal(compare(theirs, mine, 2).length, 2);
  assert.deepEqual(compare(theirs, theirs, 10), []);
  // A file with nothing yet, or a sheet only one side has, compares against empty cells.
  assert.deepEqual(compare(undefined, book({ 0: { 0: { v: "New" } } }, "Plan"), 10), [{ place: "Plan!A1", theirs: "", mine: "New" }]);
});

test("a document's draft differs from the file by paragraph", () => {
  const compare = comparisonOf("doc")!;
  assert.deepEqual(compare({ body: { dataStream: "One\rTwo\r\n" } }, { body: { dataStream: "One\rTwo, changed\rThree\r\n" } }, 10), [
    { place: "¶ 2", theirs: "Two", mine: "Two, changed" },
    { place: "¶ 3", theirs: "", mine: "Three" },
  ]);
  assert.equal(comparisonOf("slide"), undefined);
});

test("buildSelectiveSnapshot keeps accepted changes and reverts rejected cells and paragraphs", () => {
  const theirsSheet = book({ 0: { 0: { v: "Keep" }, 1: { v: 1 } }, 1: { 0: { v: 10 } } });
  const mineSheet = book({ 0: { 0: { v: "Keep" }, 1: { v: 2 } }, 1: { 0: { v: 20 }, 1: { v: 99 } } });
  const selectiveSheet = buildSelectiveSnapshot("sheet", theirsSheet, mineSheet, new Set(["Sheet1!B1", "Sheet1!B2"]))!;
  assert.deepEqual(comparisonOf("sheet")!(theirsSheet, selectiveSheet, 10), [
    { place: "Sheet1!A2", theirs: "10", mine: "20" },
  ]);

  const theirsDoc = { body: { dataStream: "Intro\rOld second\r\n" } };
  const mineDoc = { body: { dataStream: "Intro\rNew second\rAdded third\r\n" } };
  const selectiveDoc = buildSelectiveSnapshot("doc", theirsDoc, mineDoc, new Set(["¶ 2"]))!;
  assert.deepEqual(comparisonOf("doc")!(theirsDoc, selectiveDoc, 10), [
    { place: "¶ 3", theirs: "", mine: "Added third" },
  ]);
});
