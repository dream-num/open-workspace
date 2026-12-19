import assert from "node:assert/strict";
import test from "node:test";
import { buildWavePathData, locateProofreadRanges } from "./doc-proofread-overlay.ts";

test("buildWavePathData emits valid quadratic Bezier SVG segments covering width", () => {
  const path = buildWavePathData(20);
  assert.ok(path.startsWith("M 0 "));
  assert.ok(path.includes(" Q "));
  assert.ok(path.endsWith("20.0 1.4"));
  // Even narrow ranges emit both trough (0.0) and peak (2.8) so Path._setFixBoundingBox keeps scaleY = 1.
  const narrow = buildWavePathData(2);
  assert.ok(narrow.includes(" 0.0 "));
  assert.ok(narrow.includes(" 2.8 "));
});

test("locateProofreadRanges maps repeated words to distinct sequential offsets", () => {
  const stream = "Teh report mentions teh budget.\r\n";
  const located = locateProofreadRanges(stream, [
    { id: "1", category: "spelling", original: "Teh" },
    { id: "2", category: "spelling", original: "teh" },
    { id: "3", category: "grammar", original: "missing" },
  ]);
  assert.equal(located[0].startOffset, 0);
  assert.equal(located[0].endOffset, 3);
  assert.equal(located[1].startOffset, 20);
  assert.equal(located[1].endOffset, 23);
  assert.equal(located[2].startOffset, undefined);
});
