import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contrast, lowContrast, readTokens, stylesheet, tokenValue } from "../interfaces/tools/tokens.mjs";

test("the checked-in CSS comes from the two token contexts", () => {
  const path = new URL("../interfaces/google/tokens.css", import.meta.url);
  assert.equal(readFileSync(path, "utf8").replaceAll("\r\n", "\n"), stylesheet());
  for (const theme of ["light", "dark"]) assert.deepEqual(lowContrast(readTokens(theme)), []);
});

test("a token alias resolves in the chosen context", () => {
  assert.equal(tokenValue(readTokens("light"), "color.primary").hex, "#0b57d0");
  assert.equal(tokenValue(readTokens("dark"), "color.primary").hex, "#a8c7fa");
});

test("insufficient text contrast identifies the semantic pair", () => {
  const tokens = readTokens("light");
  tokens.set("color.on-primary", { type: "color", value: "{color.primary}" });
  assert.deepEqual(lowContrast(tokens), [{ foreground: "on-primary", background: "primary", ratio: 1 }]);
  assert.equal(contrast({ components: [0, 0, 0] }, { components: [1, 1, 1] }), 21);
});
