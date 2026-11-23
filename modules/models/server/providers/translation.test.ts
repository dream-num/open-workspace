import assert from "node:assert/strict";
import { test } from "node:test";
import type { Provider } from "./index.ts";
import { deepLTarget, translateBatches, translateWith } from "./translation.ts";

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

test("match the longest valid glossary term against the unsplit source, including when a longer candidate is only a word prefix", async () => {
  const provider: Provider = {
    async generate(_model, request) {
      const { texts } = JSON.parse(request.messages[1].content as string);
      return { text: JSON.stringify({ translations: texts }), finish: "stop", toolCalls: [], usage: {} };
    },
    async listModels() { return []; }, async embed() { throw new Error("unused"); },
  };
  const prefix = "x".repeat(2000);
  const texts = ["Acme Program, Acme Pro, Acme!", prefix + "Acme!", "甲Acme Pro"];
  const result = await translateBatches({ texts, use: "u", to: "fr", terms: [{ source: "Acme Pro", target: "Grande" }, { source: "Acme", target: "Petit" }] },
    async batch => (await translateWith({ address: "mock", family: "openai-compatible" }, provider, "test", batch, new AbortController().signal)).texts);
  assert.deepEqual(result, ["Petit Program, Grande, Petit!", prefix + "Acme!", "甲Grande"]);
});

test("empty decoded XML is a provider failure", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((_request, response) => response.end(JSON.stringify({ translations: [{ text: "<r>   </r>" }] })));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as import("node:net").AddressInfo).port;
    const endpoint = { address: "http://127.0.0.1:" + port, family: "deepl" as const };
    const { providerFor } = await import("./index.ts");
    await assert.rejects(translateWith(endpoint, providerFor(endpoint), "deepl-translation",
      { texts: ["Keep this paragraph"], use: "u", to: "fr", terms: [{ source: "unmatched", target: "x" }] }, new AbortController().signal), /incomplete translation/u);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


test("DeepL uses its protocol language codes while preserving regional English, Portuguese and Chinese scripts", () => {
  assert.deepEqual(["fr-FR", "ja-JP", "en-GB", "en-US", "pt-PT", "pt-BR", "zh-CN", "zh-HK", "zh-TW", "zh-Hans-HK", "zh-Hant-CN"].map(deepLTarget),
    ["FR", "JA", "EN-GB", "EN-US", "PT-PT", "PT-BR", "ZH-HANS", "ZH-HANT", "ZH-HANT", "ZH-HANS", "ZH-HANT"]);
});
