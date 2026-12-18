import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyBrand, brandContexts, brandFollowers, brandSteps, contrast, declaredColorPairs, declaredContrastProblems, listPacks, lowContrast, paletteContexts, readTokens, retiredStyleProblems, stylesheet, styleProblems, tokenValue } from "../interfaces/tools/tokens.mjs";
import { BRAND_STEPS, brandFonts, brandRamp, brandShapes, checkBrandColor } from "../platform/server-core/src/config/brand.ts";

test("every pack's checked-in CSS matches its token contexts and passes all contrasts in light, dark, and every palette", () => {
  const packs = listPacks();
  assert.ok(packs.includes("google") && packs.includes("slack"), `packs: ${packs.join(", ")}`);
  for (const pack of packs) {
    const path = new URL(`../interfaces/${pack}/tokens.css`, import.meta.url);
    assert.equal(readFileSync(path, "utf8").replaceAll("\r\n", "\n"), stylesheet(undefined, undefined, pack), pack);
    const palettes = [undefined, ...paletteContexts(pack).map((entry) => entry.context)];
    for (const palette of palettes) {
      const contexts = palette ? { palette } : {};
      for (const theme of ["light", "dark"]) {
        assert.deepEqual(lowContrast(readTokens(theme, contexts, pack)), [], `${pack}/${palette ?? "default"}/${theme}`);
      }
    }
  }
});

test("every interface pack keeps its control geometry across themes", () => {
  for (const pack of listPacks()) {
    const light = readTokens("light", {}, pack);
    const dark = readTokens("dark", {}, pack);
    for (const key of ["control-height.default", "control-height.compact", "control-size.checkbox", "control-size.radio",
      "control-gap.label", "control-gap.inline", "control-gap.field", "control-gap.section"]) {
      const size = tokenValue(light, key);
      assert.equal(size.unit, "px", pack + " " + key);
      assert.ok(size.value > 0, pack + " " + key);
      assert.deepEqual(tokenValue(dark, key), size, pack + " " + key);
    }
    assert.ok(tokenValue(light, "control-height.compact").value < tokenValue(light, "control-height.default").value, pack);
  }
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

test("CSS checks the colors used together, including a palette step that only fails in dark mode", () => {
  const rules = declaredColorPairs(`
    /* .unused { background: var(--ow-color-primary); color: var(--ow-color-primary); } */
    .save { color: var(--ow-color-on-primary); background: var(--ow-color-primary); }
    .save:hover:not(:disabled) { background-color: var(--ow-color-primary); color: var(--ow-palette-neutral-0); }
    :root[data-theme="light"] .save:active { color: var(--ow-palette-neutral-0); background: var(--ow-color-primary); }
    .save:disabled { background: var(--ow-color-surface); color: var(--ow-color-on-surface-disabled); }
    .link { border-color: var(--ow-color-surface); background: var(--ow-color-surface); }
  `).map(pair => ({ ...pair, file: "example.css" }));
  assert.equal(rules.length, 3);
  for (const pack of listPacks()) {
    assert.deepEqual(declaredContrastProblems(rules, readTokens("light", {}, pack), "light"), []);
    const issues = declaredContrastProblems(rules, readTokens("dark", {}, pack), "dark");
    assert.equal(issues.length, 1);
    assert.match(issues[0], /example.css .save:hover.*--ow-palette-neutral-0 on --ow-color-primary/);
  }
});

test("a text color inherited from a page cannot be paired with a solid action background", () => {
  const rules = declaredColorPairs(`
    @media (max-width: 600px) {
      .action { background: var(--ow-color-primary); color: var(--ow-color-on-surface); }
    }
  `).map(pair => ({ ...pair, file: "narrow.css" }));
  for (const pack of listPacks()) {
    for (const theme of ["light", "dark"]) {
      assert.equal(declaredContrastProblems(rules, readTokens(theme, {}, pack), theme).length, 1);
    }
  }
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
  const path = new URL("../interfaces/google/skin/editor.css", import.meta.url);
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
  const settings = "modules/localization/client/settings.css";
  writeFileSync(join(root, settings), ".field { border-color: var(--g-line); }");
  writeFileSync(join(root, module, "node_modules", "vendor.css"), ":root { --g-vendor: red; }");
  assert.deepEqual(retiredStyleProblems(root), [`${settings}: retired token --g-line`]);
});

// U4/U9: a brand is written over every pack, so every pack is checked against everything a brand may hold
// (platform/server-core/src/config/brand.ts), including dark-step chrome bindings on tinted-chrome packs.
const branded = (theme, color, pack = "google") => applyBrand(readTokens(theme, {}, pack), brandRamp(color), theme);

test("every pack's primary ramp has the steps a brand's color replaces", () => {
  for (const pack of listPacks()) {
    assert.deepEqual(brandSteps(readTokens("light", {}, pack)), BRAND_STEPS.map((step) => `palette.primary.${step}`), pack);
    // The pack's own color gives its own ramp, so a brand of that color changes nothing a person can see.
    const tokens = readTokens("light", {}, pack);
    const ramp = brandRamp(tokenValue(tokens, "palette.primary.600").hex);
    for (const step of BRAND_STEPS) {
      const own = tokenValue(tokens, `palette.primary.${step}`).hex;
      const apart = [1, 3, 5].map((at) => Math.abs(parseInt(own.slice(at, at + 2), 16) - parseInt(ramp[step].slice(at, at + 2), 16)));
      assert.ok(Math.max(...apart) <= 24, `${pack} step ${step}: ${ramp[step]} for ${own}`);
    }
  }
});

test("every color a brand may hold passes every pack's text and chrome contrasts, in light and dark", () => {
  // A wheel of hues at several strengths, each made as light as the brand's rule lets it be, and black.
  const colors = new Set(["#000000", "#0b57d0", "#1264a3", "#444444"]);
  for (let hue = 0; hue < 360; hue += 5) {
    for (const [saturation, lightness] of [[1, 0.5], [0.8, 0.35], [0.5, 0.45], [0.25, 0.4]]) {
      const channel = (shift) => {
        const k = (shift + hue / 30) % 12;
        return Math.round(255 * (lightness - saturation * Math.min(lightness, 1 - lightness) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
      };
      const color = `#${[0, 8, 4].map((shift) => channel(shift).toString(16).padStart(2, "0")).join("")}`;
      const checked = checkBrandColor(color);
      colors.add(checked.readable ? color : checked.nearest);
    }
  }
  assert.ok(colors.size > 100);
  for (const pack of listPacks()) {
    for (const color of colors) {
      assert.equal(checkBrandColor(color).readable, true, color);
      for (const theme of ["light", "dark"]) assert.deepEqual(lowContrast(branded(theme, color, pack)), [], `${pack} ${color} in ${theme}`);
    }
  }
  // What the rule refuses is what the pack could not show: the color fails a pair of the pack's own.
  for (const color of ["#ffcc00", "#1a73e8", "#ff6d00"]) {
    assert.equal(checkBrandColor(color).readable, false, color);
    assert.notDeepEqual(lowContrast(branded("light", color, "google")), [], color);
  }
});

test("every pack brings a context for every shape and font a brand may choose, and Slack declares pure DTCG palettes", () => {
  for (const pack of listPacks()) {
    const contexts = Object.fromEntries(brandContexts(pack).map(({ name, contexts: each }) => [name, each.map(({ context }) => context)]));
    assert.deepEqual(contexts, { shape: brandShapes.filter((shape) => shape !== "default"), font: brandFonts.filter((font) => font !== "default") }, pack);
    assert.equal(tokenValue(readTokens("light", { shape: "square" }, pack), "radius.pill").value, 0, pack);
    assert.equal(tokenValue(readTokens("light", { shape: "soft" }, pack), "radius.28").value, 8, pack);
    assert.equal(tokenValue(readTokens("light", { shape: "square" }, pack), "radius.circle"), 50, pack);
    assert.deepEqual(tokenValue(readTokens("dark", { font: "serif" }, pack), "font.family.body").at(-1), "serif", pack);
    assert.throws(() => readTokens("light", { shape: "blob" }, pack), /no context "blob"/);
  }
  assert.deepEqual(paletteContexts("slack").map((entry) => entry.context), ["slate", "emerald", "plum"]);
  assert.equal(tokenValue(readTokens("light", {}, "slack"), "color.chrome").hex, "#1d3c5c");
  assert.equal(tokenValue(readTokens("dark", { palette: "plum" }, "slack"), "color.chrome").hex, "#1c091d");
  assert.deepEqual(brandFollowers(readTokens("light")), [
    { name: "color.primary-hover", step: "palette.primary.600", alpha: 0.08 }, { name: "color.switch-track", step: "palette.primary.600", alpha: 0.45 },
  ]);
  const css = stylesheet();
  assert.match(css, /:root\[data-brand-color\]:not\(\[data-theme="dark"\]\) \{\n  --ow-color-primary-hover: color-mix\(in srgb, var\(--ow-palette-primary-600\) 8%, transparent\);/);
  assert.match(css, /:root\[data-brand-color\]\[data-theme="dark"\] \{\n  --ow-color-primary-hover: color-mix\(in srgb, var\(--ow-palette-primary-200\) 8%, transparent\);/);
  assert.match(css, /:root\[data-shape="square"\] \{[^}]*--ow-radius-pill: 0px;/);
  assert.match(css, /:root\[data-font="system"\] \{\n  --ow-font-family-display: system-ui,/);
  const slackCss = stylesheet(undefined, undefined, "slack");
  assert.match(slackCss, /:root\[data-palette="slate"\] \{\n  --ow-color-chrome: #eceef1;/);
  assert.match(slackCss, /:root\[data-theme="dark"\]\[data-palette="emerald"\] \{\n  --ow-color-chrome: #0b241d;/);
  assert.match(slackCss, /:root\[data-brand-color\]:not\(\[data-theme="dark"\]\) \{[^}]*--ow-color-chrome: var\(--ow-palette-primary-900\);/);
});

test("U6: module client stylesheets hold zero hardcoded color literals and zero :not(.ph-bar button) selectors", () => {
  const root = join(import.meta.dirname, "..");
  const files = globSync("modules/*/client/**/*.css", { cwd: root }).sort();
  assert.ok(files.length >= 50, "module client stylesheets are scanned");
  const problems = [];
  for (const file of files) {
    const raw = readFileSync(join(root, file), "utf8");
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/url\([^)]*\)/g, "")
      .replace(/\[[^\]{}]*\](?=[^{}]*\{)/g, "");
    const colors = stripped.match(/#[\da-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g) ?? [];
    for (const literal of colors) problems.push(`${file}: color literal ${literal}`);
    if (stripped.includes(":not(.ph-bar button)")) problems.push(`${file}: legacy selector :not(.ph-bar button)`);
  }
  assert.deepEqual(problems, []);
});
