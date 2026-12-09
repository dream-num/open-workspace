import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { physicalSides } from "../direction.ts";

const here = import.meta.dirname;
const root = join(here, "../../../..");

test("atmosphere.css uses only logical sides (GLB-044 / GAT-23)", () => {
  const css = readFileSync(join(here, "atmosphere.css"), "utf8");
  assert.deepEqual(physicalSides(css), []);
});

test("atmosphere.css uses 100% --ow-* design tokens with zero raw colors, radii, or fonts (BP67)", async () => {
  const { styleProblems } = await import(join(root, "interfaces/tools/tokens.mjs")) as {
    styleProblems: (css: string) => string[];
  };
  const css = readFileSync(join(here, "atmosphere.css"), "utf8");
  assert.deepEqual(styleProblems(css), []);
});

test("HairlineStage covers all architectural variants with token-backed SVG strokes and fills", () => {
  const source = readFileSync(join(here, "HairlineStage.tsx"), "utf8");
  for (const variant of ["portal", "models", "speech", "features", "starter", "profile", "agent", "skills", "meet-empty", "calls-empty"]) {
    assert.ok(source.includes(`case "${variant}":`), `HairlineStage missing variant "${variant}"`);
  }
  assert.equal(/#[\da-f]{3,8}\b/i.test(source), false, "HairlineStage must not hardcode raw hex colors");
});
