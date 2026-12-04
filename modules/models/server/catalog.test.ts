import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilitiesOf, entryOf, serves } from "./catalog.ts";

/* What the module's catalog says the models a connection lists can do (catalog.ts). */

test("the catalog knows the families it keeps, through a relay's prefix, and takes an unknown model for chat", () => {
  const of = (id: string, extra = {}) => capabilitiesOf({ id, ...extra });
  assert.deepEqual(of("gpt-4.1-mini"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("openai/o3"), ["chat", "tools", "structured-output", "images-in", "reasoning"]);
  assert.deepEqual(of("anthropic/claude-sonnet-4"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("text-embedding-3-small"), ["embedding"]);
  assert.deepEqual(of("whisper-1"), ["transcription"]);
  assert.deepEqual(of("tts-1-hd"), ["speech"]);
  for (const id of ["gpt-image-1", "openai/dall-e-3", "imagen-4.0-generate-001", "stable-diffusion-3.5-large", "sdxl-turbo", "flux.1-schnell"]) assert.deepEqual(of(id), ["image"], id);
  // A chat model that also reads images is not one that draws them.
  assert.deepEqual(of("gemini-2.5-flash"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("deepseek-reasoner"), ["chat", "reasoning"]);
  assert.deepEqual(of("qwen2.5-vl-72b-instruct"), ["chat", "images-in"]);
  assert.deepEqual(of("qwen2.5-0.5b-instruct"), ["chat", "tools", "structured-output"]);
  assert.deepEqual(of("qwen2.5:7b"), ["chat", "tools", "structured-output"]);
  assert.deepEqual(of("nomic-embed-text-v1.5"), ["embedding"]);
  assert.deepEqual(of("bge-m3"), ["embedding"]);
  assert.deepEqual(of("my-own-model"), ["chat"]);
  assert.deepEqual(of("gemini-embedding-001", { embeds: true }), ["embedding"]);
});

test("a listed model keeps an administrator's corrections, its switch and its price; a new one is on", () => {
  const known = { connection: "c1", model: "my-own-model", name: "Ours", capabilities: ["chat" as const, "tools" as const], corrected: true, enabled: false, price: { input: 1, output: 2 } };
  assert.deepEqual(entryOf("c1", { id: "my-own-model", contextLength: 32_000 }, known), { ...known, contextLength: 32_000 });
  assert.deepEqual(entryOf("c1", { id: "gpt-4.1", name: "GPT-4.1" }), { connection: "c1", model: "gpt-4.1", name: "GPT-4.1", capabilities: ["chat", "tools", "structured-output", "images-in"], corrected: false, enabled: true });
  assert.equal(serves({ capabilities: ["chat", "tools"] }, "chat", ["tools"]), true);
  assert.equal(serves({ capabilities: ["chat", "tools"] }, "vision"), false);
  assert.equal(serves({ capabilities: ["chat"] }, "fast", ["structured-output"]), false);
  assert.equal(serves({ capabilities: ["image"] }, "image"), true);
  assert.equal(serves({ capabilities: ["chat", "images-in"] }, "image"), false);
});
