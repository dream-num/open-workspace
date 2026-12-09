import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSymbolPath, type SymbolPaths } from "./symbolPaths.ts";

const sample: SymbolPaths = {
  name: "Folder",
  d20: "M20-outline",
  d24: "M24-outline",
  d48: "M48-outline",
  f20: "M20-fill",
  f24: "M24-fill",
};

test("resolveSymbolPath selects opsz=20 for rendered sizes <= 20px", () => {
  assert.equal(resolveSymbolPath(sample, 14, false), "M20-outline");
  assert.equal(resolveSymbolPath(sample, 16, false), "M20-outline");
  assert.equal(resolveSymbolPath(sample, 20, false), "M20-outline");
  assert.equal(resolveSymbolPath(sample, "18", false), "M20-outline");
  assert.equal(resolveSymbolPath(sample, 20, true), "M20-fill");
});

test("resolveSymbolPath selects opsz=24 for rendered sizes 21..39px", () => {
  assert.equal(resolveSymbolPath(sample, 22, false), "M24-outline");
  assert.equal(resolveSymbolPath(sample, 24, false), "M24-outline");
  assert.equal(resolveSymbolPath(sample, 32, false), "M24-outline");
  assert.equal(resolveSymbolPath(sample, 24, true), "M24-fill");
});

test("resolveSymbolPath selects opsz=48 for large outlined icons >= 40px and falls back cleanly", () => {
  assert.equal(resolveSymbolPath(sample, 40, false), "M48-outline");
  assert.equal(resolveSymbolPath(sample, 48, false), "M48-outline");
  assert.equal(resolveSymbolPath(sample, 48, true), "M24-fill");

  const withoutLarge: SymbolPaths = { name: "Search", d20: "M20", d24: "M24" };
  assert.equal(resolveSymbolPath(withoutLarge, 48, false), "M24");
  assert.equal(resolveSymbolPath(withoutLarge, 20, true), "M20");
});
