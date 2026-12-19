import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProofreadEdits, checkedAcceptedEdits, parsedCondense, parsedProofread, proofreadDocument, proofreadMessages, wordCount } from "./docs-ai.ts";

test("long reviews recheck empty results and apply only local, figure-preserving edits in source order", async () => {
  const text = "The shiping fee is 25. " + "A complete sentence. ".repeat(800) + "Keep the ordr.";
  let reads = 0;
  const result = await proofreadDocument(text, async part => {
    if (!part.includes("shiping") || ++reads === 1) return { suggestions: [] };
    return { suggestions: [
      { original: "ordr", replacement: "order" },
      { original: "shiping", replacement: "shipping" },
      { original: "25", replacement: "35" },
      { original: "absent", replacement: "present" },
    ] };
  });
  assert.equal(reads, 2);
  assert.equal(result.correctedText, text.replace("shiping", "shipping").replace("ordr", "order"));
  assert.deepEqual(result.suggestions.map(s => [s.id, s.original]), [["s-1", "shiping"], ["s-2", "ordr"]]);
});

test("compact passages share a bounded first read and still recover a missed edit on review", async () => {
  const text = ("The shiping fee is 25. " + "Quarterly sales and project progress. ".repeat(900)).slice(0, 32_000);
  const reads: string[] = [];
  const result = await proofreadDocument(text, async sample => {
    reads.push(sample);
    return { suggestions: [
      { original: "25", replacement: "35" },
      ...(reads.length === 2 ? [{ original: "shiping", replacement: "shipping" }] : []),
    ] };
  });
  assert.equal(reads.length, 2);
  assert.ok(reads.every(part => part.includes("shiping") && part.length < 500));
  assert.notEqual(reads[0], reads[1]);
  assert.equal(result.correctedText, text.replace("shiping", "shipping"));
});

test("a run crossing chunk boundaries is folded once while its distinct tail remains reviewable", async () => {
  const text = "A shiping fee. " + "\u9500\u552e\u548c\u9879\u76ee\u8fdb\u5ea6\u3002".repeat(1300) + "Latest ordr.";
  const reads: string[] = [];
  const result = await proofreadDocument(text, async sample => {
    reads.push(sample);
    return { suggestions: [{ original: "shiping", replacement: "shipping" }, { original: "ordr", replacement: "order" }] };
  });
  assert.equal(reads[0], "A shiping fee. \u9500\u552e\u548c\u9879\u76ee\u8fdb\u5ea6\u3002Latest ordr.");
  assert.equal(result.correctedText, text.replace("shiping", "shipping").replace("ordr", "order"));
});

test("shared snippets in a packed response require a separate contextual check", async () => {
  const text = "She reads Polish well. " + "A complete sentence. ".repeat(800) + "We should Polish the car.";
  const result = await proofreadDocument(text, async part => ({
    suggestions: part.includes("the car") ? [{ original: "Polish", replacement: "polish" }] : [],
  }));
  assert.equal(result.correctedText, text.replace("should Polish", "should polish"));
});

test("accepting a second-pass edit targets the reviewed passage even when another batch contains the same word", async () => {
  const text = "She reads Polish well. " + Array.from({ length: 760 }, (_, i) => "Sentence " + i + ". ").join("") + "We should Polish the car.";
  let reads = 0;
  const result = await proofreadDocument(text, async part => ({
    suggestions: part.includes("the car") && ++reads === 2 ? [{ original: "Polish", replacement: "polish" }] : [],
  }));
  assert.equal(result.correctedText, text.replace("should Polish", "should polish"));
  assert.equal(applyProofreadEdits(text, checkedAcceptedEdits(result.suggestions)), result.correctedText);
});

test("a passage filling the entire review budget still fits a second pass", async () => {
  for (const text of ["a".repeat(9000), "\u8bed".repeat(1699)]) {
    const result = await proofreadDocument(text, async () => ({ suggestions: [] }));
    assert.equal(result.correctedText, text);
    assert.equal(result.changed, false);
  }
});

test("short reviews need no retry", async () => {
  let reads = 0;
  await proofreadDocument("Already correct.", async () => { reads++; return { suggestions: [] }; });
  assert.equal(reads, 1);
});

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

test("a partial phrase at a page boundary cannot duplicate a completion at the first match", () => {
  const source = "The project timeline. The project time";
  const parsed = parsedProofread({ suggestions: [{ original: "project time", replacement: "project timeline" }] }, source);
  assert.equal(parsed.correctedText, source);
  assert.deepEqual(parsed.suggestions, []);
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

test("a repeated paragraph cannot crowd out the typo or change the source used by the editor", () => {
  const repeated = "Forecast pending. ".repeat(100);
  const text = "Billng. " + repeated + "Tail";
  const messages = proofreadMessages({ name: "Q4", text });
  assert.match(JSON.stringify(messages), /Billng\. Forecast pending\. Tail/);
  const result = parsedProofread({ suggestions: [{ original: "Billng", replacement: "Billing" }] }, text);
  assert.equal(result.correctedText, "Billing. " + repeated + "Tail");
});
