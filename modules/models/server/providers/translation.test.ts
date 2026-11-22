import assert from "node:assert/strict";
import { test } from "node:test";
import type { Provider } from "./index.ts";
import { translateBatches, translateWith } from "./translation.ts";

test("long multilingual segments stay in order, with their whitespace, surrogate pairs and terms intact across requests", async () => {
  const phrase = "Project Rocket";
  const first = "宇".repeat(1995) + phrase + " together  " + "🚀".repeat(2000);
  const texts = [first, "  ", ...Array.from({ length: 100 }, (_, i) => " short " + i + " ")];
  const batches: string[][] = [];
  const result = await translateBatches({ use: "u", to: "zh-Hant", terms: [{ source: phrase, target: "專案" }], texts }, async batch => {
    assert.equal(batch.to, "zh-Hant");
    assert.ok(batch.texts.length <= 40);
    assert.ok(batch.texts.join("").length <= 2000);
    assert.ok(batch.texts.every(t => Buffer.from(t).toString("utf8") === t));
    batches.push(batch.texts);
    return batch.texts.map(t => t.replace(phrase, "專案"));
  });
  assert.ok(batches.length > 3);
  assert.deepEqual(result, [first.replace(phrase, "專案"), ...texts.slice(1)]);
});

test("a model moving a protected term into another segment fails closed without revealing source text", async () => {
  const provider: Provider = {
    async generate(_model, request) {
      const { texts } = JSON.parse(request.messages[1].content as string) as { texts: string[] };
      return { text: JSON.stringify({ translations: texts.reverse() }), finish: "stop", toolCalls: [], usage: {} };
    },
    async listModels() { return []; }, async embed() { throw new Error("unused"); },
  };
  await assert.rejects(translateWith({ address: "mock", family: "openai-compatible" }, provider, "test",
    { use: "u", to: "zh", texts: ["Acme", "Rocket"], terms: [{ source: "Acme", target: "公司" }, { source: "Rocket", target: "产品" }] },
    new AbortController().signal), /incomplete translation/);
});
