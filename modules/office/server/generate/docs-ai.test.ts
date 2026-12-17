import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProofreadEdits, parsedCondense, parsedProofread, wordCount } from "./docs-ai.ts";

test("proofreading rejects invented figures and paragraph rewrites while retaining a local correction", () => {
  const original = "The shiping rate is 2.5%. The team is meeting on Friday.";
  const result = parsedProofread({ suggestions: [
    { original: "shiping", replacement: "shipping" },
    { original: "2.5%", replacement: "3.5%" },
    { original: "Friday", replacement: "Friday at 4" },
    { original: "The team is meeting on Friday.", replacement: "Sold." },
    { original: "rate", replacement: "rate including an additional charge" },
  ] }, original);
  assert.equal(result.correctedText, original.replace("shiping", "shipping"));
  assert.equal(result.suggestions.length, 1);
});

test("wordCount counts English words and CJK characters", () => {
  assert.equal(wordCount("The bridge opened on June 12."), 6);
  assert.equal(wordCount("东桥通车计划"), 6);
  assert.equal(wordCount(""), 0);
});

test("parsedProofread and applyProofreadEdits handle structured suggestions and selective apply", () => {
  const original = "The box contain six bolts. Its ready for shiping.";
  const parsed = parsedProofread({
    suggestions: [
      { category: "grammar", original: "box contain", replacement: "box contains", explanation: "Subject-verb agreement." },
      { category: "spelling", original: "shiping", replacement: "shipping", explanation: "Double p in shipping." },
    ],
  }, original);
  assert.equal(parsed.changed, true);
  assert.equal(parsed.correctedText, "The box contains six bolts. Its ready for shipping.");
  const part = "\n  No edits.\n";
  assert.deepEqual(parsedProofread({ suggestions: [] }, part), { suggestions: [], changed: false, correctedText: part });
  assert.equal(parsed.suggestions.length, 2);
  assert.equal(parsed.suggestions[0].id, "s-1");
  // Selective apply of only the first suggestion leaves the second untouched.
  assert.equal(
    applyProofreadEdits(original, [parsed.suggestions[0]]),
    "The box contains six bolts. Its ready for shiping.",
  );
});

test("parsedCondense returns validated heading and paragraph blocks with plain text", () => {
  const result = parsedCondense({
    blocks: [
      { kind: "heading", level: 2, text: "Summary" },
      { kind: "paragraph", text: "East Bridge passed inspection and reopens Monday." },
    ],
  });
  assert.ok(result);
  assert.equal(result.blocks.length, 2);
  assert.equal(result.text, "## Summary\nEast Bridge passed inspection and reopens Monday.");
});
