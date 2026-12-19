import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyLocalCorrection,
  extractSheetTextEntries,
  extractSlideTextEntries,
  mapSheetSuggestions,
  mapSlideSuggestions,
  SLIDE_NOTES_ELEMENT_ID,
} from "./office-proofread.ts";

test("extractSheetTextEntries keeps text cells with exact A1 coordinates and skips numbers and formulas", () => {
  const entries = extractSheetTextEntries([
    ["Product", 120, "=SUM(B1:B2)"],
    ["Shiping delay", "42", ""],
  ], "B2:D3");
  assert.deepEqual(entries, [
    { cell: "B2", text: "Product" },
    { cell: "B3", text: "Shiping delay" },
  ]);
  const mapped = mapSheetSuggestions("Sheet1", entries, [
    { id: "s1", category: "spelling", original: "Shiping", replacement: "Shipping", explanation: "Double p." },
  ]);
  assert.deepEqual(mapped, [{
    id: "sp-1",
    sheet: "Sheet1",
    cell: "B3",
    category: "spelling",
    original: "Shiping",
    replacement: "Shipping",
    explanation: "Double p.",
  }]);
});

test("extractSlideTextEntries includes text boxes and speaker notes and maps corrections cleanly", () => {
  const entries = extractSlideTextEntries({
    name: "Q4",
    width: 960,
    height: 540,
    slides: [
      {
        id: "s-1",
        number: 1,
        elements: [{ id: "el-1", type: "shape", text: "Quartely review", left: 0, top: 0, width: 100, height: 40 }],
        notes: "Remeber to highlight margin",
      },
    ],
  });
  assert.equal(entries.length, 2);
  assert.equal(entries[1].elementId, SLIDE_NOTES_ELEMENT_ID);
  const mapped = mapSlideSuggestions(entries, [
    { id: "1", category: "spelling", original: "Quartely", replacement: "Quarterly", explanation: "Missing r." },
    { id: "2", category: "spelling", original: "Remeber", replacement: "Remember", explanation: "Missing m." },
  ]);
  assert.equal(mapped.length, 2);
  assert.equal(mapped[0].elementId, "el-1");
  assert.equal(mapped[1].elementId, SLIDE_NOTES_ELEMENT_ID);
});

test("applyLocalCorrection replaces text while blocking numeric edits", () => {
  assert.equal(applyLocalCorrection("Shiping 42 units", "Shiping", "Shipping"), "Shipping 42 units");
  assert.equal(applyLocalCorrection("Shiping 42 units", "42", "43"), undefined);
});
