import assert from "node:assert/strict";
import { test } from "node:test";
import { selectedSheetResult, sheetReadback } from "./sheet-selection.ts";

test("a qualified reference cannot publish a value from the active sheet", () => {
  const read = { range: "A22", sheet: "Sales", values: [["active value"]] };
  for (const prompt of [
    "Read cell Budget!A22", "Read cell 'Budget report'!$A$22", "Read cell A22 from the Budget worksheet.",
    "Read Sheet2 cell A22", "读取 Sheet2 的 A22 的值", "Read Budget's A22 value", "Read cell A22 from 2025",
    "Read cell A22 in Budget", "Read cell A22 on the sheet named Budget", "读取预算表里的A22的值",
  ]) assert.equal(sheetReadback(prompt, read, 100), undefined, prompt);
  assert.equal(sheetReadback("Read A22 in the active worksheet.", read, 100), "active value");
  assert.equal(sheetReadback("请读取当前电子表格中第二行第二列的数值，只回答数字。", { range: "B2", values: [[168]] }, 100), "168");
  assert.equal(sheetReadback("Read the rows in this sheet. Give the exact last row label from A22.", read, 100), "active value");
});

test("readback addresses the authorized range with its row and column offsets", () => {
  const read = { range: "Z20:AA21", values: [[0, false], ["tail", "verified"]] };
  assert.equal(sheetReadback("Tell me the value of AA21.", read, 100), "verified");
  assert.equal(sheetReadback("Read Z20:AA21 and return the exact value of AA20.", read, 100), "false");
  assert.equal(sheetReadback("Show cell Z20", read, 100), "0");
  assert.equal(sheetReadback("Show cell AB20", read, 100), undefined);
  assert.equal(sheetReadback("Read cell AA21", { ...read, note: "Only the first row." }, 100), undefined);
  assert.equal(sheetReadback("Calculate the sum of AA21 and Z20", read, 100), undefined);
  assert.equal(sheetReadback("Read the rows in this sheet.", { ...read, sheet: "Data", sheets: [{ name: "Data", rows: 21, columns: 27 }] }, 500), undefined);
  assert.equal(sheetReadback("Read the rows in this sheet.", read, 8), undefined);
  assert.equal(sheetReadback("Read the rows in this sheet.", read, 500), undefined);
  const full = { ...read, range: "A1:B2", sheet: "Data", sheets: [{ name: "Data", rows: 2, columns: 2 }] };
  assert.match(sheetReadback("Read the rows in this sheet.", full, 500)!, /verified/);
  assert.equal(sheetReadback("Read the selected rows.", full, 500), undefined);
  assert.equal(sheetReadback("Read the rows in this sheet.", { ...full, values: [[1]] }, 500), undefined);
});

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

test("a confirmed blank is distinct from an omitted or partial cell", () => {
  const read = { range: "AA5:AB5", values: [[0, null]] };
  assert.equal(sheetReadback("Read cell AB5", read, 100), null);
  assert.equal(sheetReadback("Read cell AA6", read, 100), undefined);
  assert.equal(sheetReadback("Read cell AB5", { ...read, note: "Partial" }, 100), undefined);
});
