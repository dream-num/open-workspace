import assert from "node:assert/strict";
import { test } from "node:test";
import { DataValidationOperator, DataValidationRenderMode, DataValidationType } from "@univerjs/core";
import { checkboxValidationRule, dropdownValidationRule } from "./sheet-validation.ts";

test("checkboxValidationRule clears leaked operator and formula defaults from createDefaultNewRule", () => {
  const defaultRule = {
    uid: "r1",
    type: DataValidationType.DECIMAL,
    operator: DataValidationOperator.EQUAL,
    formula1: "100",
    formula2: "200",
    ranges: [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }],
  };
  const merged = { ...defaultRule, ...checkboxValidationRule() };
  assert.equal(merged.type, DataValidationType.CHECKBOX);
  assert.equal(merged.operator, undefined);
  assert.equal(merged.formula1, undefined);
  assert.equal(merged.formula2, undefined);
});

test("dropdownValidationRule clears leaked operator and seeds valid list options in chip mode", () => {
  const defaultRule = {
    uid: "r2",
    type: DataValidationType.DECIMAL,
    operator: DataValidationOperator.EQUAL,
    formula1: "100",
    ranges: [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }],
  };
  const merged = { ...defaultRule, ...dropdownValidationRule("选项 1", "选项 2") };
  assert.equal(merged.type, DataValidationType.LIST);
  assert.equal(merged.operator, undefined);
  assert.equal(merged.formula1, "选项 1,选项 2");
  assert.equal(merged.formula2, "");
  assert.equal(merged.renderMode, DataValidationRenderMode.CUSTOM);
});
