import assert from "node:assert/strict";
import { test } from "node:test";
import { selectedSheetResult } from "./sheet-selection.ts";

test("only the complete selected worksheet result fits at the serialized input boundary", () => {
  const view = { sheet: "Inventory", sheets: [], range: "A1:B1", values: [["Crates", "7"]], formulas: { B1: "=5+2" } };
  const text = JSON.stringify(view);
  assert.deepEqual(selectedSheetResult(view, text.length), { text, isError: false });
  for (const refused of [selectedSheetResult(view, text.length - 1), selectedSheetResult({ ...view, note: "Only the first row was read." }, 16000)]) {
    assert.equal(refused.incompleteSource, true);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /smaller range/);
    assert.doesNotMatch(refused.text, /Crates|Inventory|5\+2/);
  }
});
