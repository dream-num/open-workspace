import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSelectiveSnapshot, canSelectDraftChanges, columnName, comparisonOf, draftFormulaView } from "./compare.ts";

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

test("draft comparisons ignore cached totals without editing the saved or merge snapshot", () => {
  const before = book({ 0: { 0: { v: 2 }, 1: { f: "=A1*10", v: 20, t: 2, s: "currency" } } });
  const after = book({ 0: { 0: { v: 3 }, 1: { f: "=A1*10", v: 10, t: 2, s: "currency" } } });
  const view = draftFormulaView(after)!;
  assert.deepEqual(view.sheets!.s1.cellData![0]![1], { f: "=A1*10", s: "currency" });
  assert.deepEqual(comparisonOf("sheet")!(draftFormulaView(before), view, 10), [{ place: "Sheet1!A1", theirs: "2", mine: "3" }]);
  assert.deepEqual(after.sheets.s1.cellData[0][1], { f: "=A1*10", v: 10, t: 2, s: "currency" });
  assert.equal(draftFormulaView(book({ 0: { 0: { v: 3 } } })), undefined);
});

test("a partial review cannot promise edits that would be truncated or mapped to another sheet", () => {
  const blank = book({});
  assert.ok(canSelectDraftChanges("sheet", blank, book({ 4999: { 199: { v: 1 } } })));
  for (const draft of [
    { sheets: {} }, book({}, "New name"), book({ 5000: { 0: { v: 1 } } }), book({ 0: { 200: { v: 1 } } }),
    book({ 0: { 0: { p: { body: { dataStream: "Rich" } } } } }), book({ 0: { 0: { v: 8, s: "bold" } } }),
  ]) {
    assert.equal(canSelectDraftChanges("sheet", blank, draft), false);
    assert.equal(canSelectDraftChanges("sheet", draft, blank), false);
  }
  const plain = { body: { dataStream: "Plan\r\n" } };
  assert.ok(canSelectDraftChanges("doc", plain, plain));
  assert.equal(canSelectDraftChanges("doc", plain, { body: { ...plain.body, sectionBreaks: [{}, {}] } }), false);
  assert.equal(canSelectDraftChanges("smartdoc", plain, { body: { ...plain.body, tables: [{}] } }), false);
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

test("buildSelectiveSnapshot keeps Univer doc paragraphs, sectionBreaks, and textRuns aligned when rejecting paragraphs of different lengths (Round 1 Finding #9)", () => {
  // Theirs: "Short\rOriginal middle paragraph\rEnd\r\n"
  // Offsets: "Short" [0..5) \r@5, "Original middle paragraph" [6..31) \r@31, "End" [32..35) \r@35, \n@36 (len 37)
  const theirs = {
    body: {
      dataStream: "Short\rOriginal middle paragraph\rEnd\r\n",
      paragraphs: [
        { startIndex: 5, paragraphStyle: { namedStyleType: 1 } },
        { startIndex: 31, paragraphStyle: { namedStyleType: 2 }, bullet: { listId: "orig-list" } },
        { startIndex: 35, paragraphStyle: { namedStyleType: 1 } },
      ],
      sectionBreaks: [{ sectionId: "sec-1", startIndex: 36 }],
      textRuns: [
        { st: 0, ed: 5, ts: { bl: 1 } },
        { st: 6, ed: 14, ts: { it: 1 } }, // "Original"
        { st: 22, ed: 31, ts: { bl: 1 } }, // "paragraph"
        { st: 32, ed: 35, ts: { fs: 12 } }, // "End"
      ],
    },
  };
  // Mine: "Short edited\rTiny\rEnd updated\rExtra\r\n"
  // Offsets: "Short edited" [0..12) \r@12, "Tiny" [13..17) \r@17, "End updated" [18..29) \r@29, "Extra" [30..35) \r@35, \n@36 (len 37)
  const mine = {
    body: {
      dataStream: "Short edited\rTiny\rEnd updated\rExtra\r\n",
      paragraphs: [
        { startIndex: 12, paragraphStyle: { namedStyleType: 3 } },
        { startIndex: 17, paragraphStyle: { namedStyleType: 1 } },
        { startIndex: 29, paragraphStyle: { namedStyleType: 4 } },
        { startIndex: 35, paragraphStyle: { namedStyleType: 1 } },
      ],
      sectionBreaks: [{ sectionId: "sec-1", startIndex: 36 }],
      textRuns: [
        { st: 0, ed: 12, ts: { bl: 1, cl: { rgb: "#111" } } }, // "Short edited"
        { st: 13, ed: 17, ts: { it: 1 } }, // "Tiny"
        { st: 22, ed: 29, ts: { ul: { s: 1 } } }, // "updated"
        { st: 30, ed: 35, ts: { bl: 1 } }, // "Extra"
      ],
    },
  };

  // Reject ¶ 2 (reverts "Tiny" -> "Original middle paragraph", much longer) and ¶ 4 (drops "Extra").
  const selective = buildSelectiveSnapshot("doc", theirs, mine, new Set(["¶ 2", "¶ 4"]))! as {
    body: {
      dataStream: string;
      paragraphs: { startIndex: number; paragraphStyle?: { namedStyleType?: number }; bullet?: { listId?: string } }[];
      sectionBreaks: { sectionId?: string; startIndex: number }[];
      textRuns: { st: number; ed: number; ts?: Record<string, unknown> }[];
    };
  };

  const stream = selective.body.dataStream;
  assert.equal(stream, "Short edited\rOriginal middle paragraph\rEnd updated\r\n");

  // Every paragraph entry must point to a real '\r' and preserve the chosen source's paragraphStyle/bullet.
  assert.equal(selective.body.paragraphs.length, 3);
  for (const p of selective.body.paragraphs) {
    assert.equal(stream[p.startIndex], "\r", `paragraph startIndex ${p.startIndex} must point to \\r`);
  }
  assert.deepEqual(selective.body.paragraphs.map((p) => p.startIndex), [12, 38, 50]);
  assert.equal(selective.body.paragraphs[0].paragraphStyle?.namedStyleType, 3, "kept ¶ 1 keeps mine style");
  assert.equal(selective.body.paragraphs[1].paragraphStyle?.namedStyleType, 2, "rejected ¶ 2 restores theirs style");
  assert.equal(selective.body.paragraphs[1].bullet?.listId, "orig-list", "rejected ¶ 2 restores theirs bullet");
  assert.equal(selective.body.paragraphs[2].paragraphStyle?.namedStyleType, 4, "kept ¶ 3 keeps mine style");

  // sectionBreaks must point to the final '\n' (stream.length - 1).
  assert.equal(selective.body.sectionBreaks.length, 1);
  assert.equal(selective.body.sectionBreaks[0].startIndex, stream.length - 1);
  assert.equal(stream[selective.body.sectionBreaks[0].startIndex], "\n");
  assert.equal(selective.body.sectionBreaks[0].sectionId, "sec-1");

  // textRuns must be sliced & re-offset accurately for each chosen paragraph!
  assert.deepEqual(
    selective.body.textRuns.map((r) => ({ text: stream.slice(r.st, r.ed), st: r.st, ed: r.ed, ts: r.ts })),
    [
      { text: "Short edited", st: 0, ed: 12, ts: { bl: 1, cl: { rgb: "#111" } } },
      { text: "Original", st: 13, ed: 21, ts: { it: 1 } },
      { text: "paragraph", st: 29, ed: 38, ts: { bl: 1 } },
      { text: "updated", st: 43, ed: 50, ts: { ul: { s: 1 } } },
    ],
  );
});
