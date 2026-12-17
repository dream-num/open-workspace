import assert from "node:assert/strict";
import test from "node:test";
import { applyCorrections, proofreadingChanges } from "./proofreading.ts";

test("long draft corrections preserve unedited bytes and reject ambiguous, overlapping or invented edits", () => {
  const source = "A box contain 15 units.\nThe shiping date is Tuesday.\n";
  const grammar = { original: "box contain", replacement: "box contains" };
  const spelling = { original: "shiping", replacement: "shipping" };
  assert.equal(applyCorrections(source, { changes: [spelling, grammar] }), "A box contains 15 units.\nThe shipping date is Tuesday.\n");
  assert.equal(applyCorrections(source, { changes: [] }), source);
  assert.equal(applyCorrections(source + source, { changes: [spelling] }), undefined);
  assert.equal(applyCorrections(source, { changes: [grammar, { original: "contain", replacement: "contains" }] }), undefined);
  assert.equal(applyCorrections(source, { changes: [{ original: "missing", replacement: "other" }] }), undefined);
  assert.equal(applyCorrections(source, { changes: [{ original: "15", replacement: "150" }] }), undefined);
  assert.equal(applyCorrections(source, { changes: [{ original: " units", replacement: "0 units" }] }), undefined);
});

test("proofreading keeps repeated words, punctuation, paragraphs and multilingual graphemes at their original offsets", () => {
  const original = "We recieved it.\nWe recieved this   mornng.";
  const corrected = "We received it!\nWe received this   morning.";
  const edits = proofreadingChanges(original, corrected, "en");
  assert.deepEqual(edits.map(change => [original.slice(change.start, change.end), change.replacement]), [
    ["recieved", "received"], [".", "!"], ["recieved", "received"], ["mornng", "morning"],
  ]);
  for (const [before, after] of [[original, corrected], ["\u{1f469}\u200d\u{1f4bb} donn\u00e9", "\u{1f469}\u200d\u{1f4bb} donn\u00e9e!"], ["One word", "One short word!"],
    ["extra extra words", "extra words"], ["\u6211\u4eec\u5f88\u5f00\u5fc3", "\u6211\u4eec\u975e\u5e38\u5f00\u5fc3"], ["", "insert"], ["delete", ""], ["same", "same"]]) {
    const applied = proofreadingChanges(before, after).reverse().reduce((text, change) => text.slice(0, change.start) + change.replacement + text.slice(change.end), before);
    assert.equal(applied, after);
  }
});
test("a rewrite beyond the comparison budget still preserves its unchanged ends", () => {
  const oldMiddle = "!".repeat(4000), newMiddle = "?".repeat(5000);
  assert.deepEqual(proofreadingChanges("A" + oldMiddle + "Z", "A" + newMiddle + "Z"), [
    { start: 1, end: 1 + oldMiddle.length, replacement: newMiddle },
  ]);
});
