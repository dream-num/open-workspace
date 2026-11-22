import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contrast, lowContrast, readTokens, retiredStyleProblems, stylesheet, styleProblems, tokenValue } from "../interfaces/tools/tokens.mjs";

test("the checked-in CSS comes from the two token contexts", () => {
  const path = new URL("../interfaces/google/tokens.css", import.meta.url);
  assert.equal(readFileSync(path, "utf8").replaceAll("\r\n", "\n"), stylesheet());
  for (const theme of ["light", "dark"]) assert.deepEqual(lowContrast(readTokens(theme)), []);
});

test("a token alias resolves in the chosen context", () => {
  assert.equal(tokenValue(readTokens("light"), "color.primary").hex, "#0b57d0");
  assert.equal(tokenValue(readTokens("dark"), "color.primary").hex, "#a8c7fa");
});

test("color rendering and contrast use the same sRGB value", () => {
  const tokens = readTokens("light");
  tokens.set("palette.primary.600", { type: "color", value: { components: [0, 0, 0], hex: "#ffffff" } });
  assert.throws(() => stylesheet(tokens), /hex fallback.*differs from its sRGB value/);
});

test("insufficient text contrast identifies the semantic pair", () => {
  const tokens = readTokens("light");
  tokens.set("color.on-primary", { type: "color", value: "{color.primary}" });
  assert.deepEqual(lowContrast(tokens), [{ foreground: "on-primary", background: "primary", ratio: 1 }]);
  assert.equal(contrast({ components: [0, 0, 0] }, { components: [1, 1, 1] }), 21);
});

test("migrated styles must use known tokens", () => {
  assert.deepEqual(styleProblems(".example { color: var(--ow-color-primary); border-radius: var(--ow-radius-4); }"), []);
  assert.deepEqual(styleProblems(".example { color: #fff; background: var(--ow-color-missing); }"), [
    "unknown token --ow-color-missing",
    'use a token for "#fff"',
  ]);
  assert.deepEqual(styleProblems(".example { font: 400 16px system-ui; height: 40px; }"), [
    'use a token for "font: 400 16px"',
    'use a token for "height: 40px"',
  ]);
});

test("the editor shell reads known interface tokens directly", () => {
  const path = new URL("../platform/client-core/src/ui/ui.css", import.meta.url);
  const css = readFileSync(path, "utf8");
  assert.doesNotMatch(css, /var\(\s*--g-/);
  assert.deepEqual(styleProblems(css), []);
});

test("the swatch label is content and its border is checked as a color", () => {
  assert.deepEqual(styleProblems('.swatch[aria-label="#ffffff"] { border-color: #fff; }'), [
    'use a token for "#fff"',
  ]);
});

test("retired aliases in module CSS are reported without scanning dependencies", (context) => {
  const root = mkdtempSync(join(tmpdir(), "workspace-tokens-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const module = join("modules", "localization");
  mkdirSync(join(root, module, "client"), { recursive: true });
  mkdirSync(join(root, module, "node_modules"), { recursive: true });
  const settings = join(module, "client", "settings.css");
  writeFileSync(join(root, settings), ".field { border-color: var(--g-line); }");
  writeFileSync(join(root, module, "node_modules", "vendor.css"), ":root { --g-vendor: red; }");
  assert.deepEqual(retiredStyleProblems(root), [`${settings}: retired token --g-line`]);
});
