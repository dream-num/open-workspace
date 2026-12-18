import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilitiesOf, entryOf, serves, supportsReasoningEffort } from "./catalog.ts";
import { reasoningProviderOptions } from "./providers/index.ts";

/* What the module's catalog says the models a connection lists can do (catalog.ts). */

test("the catalog knows the families it keeps, through a relay's prefix, and takes an unknown model for chat", () => {
  const of = (id: string, extra = {}) => capabilitiesOf({ id, ...extra });
  assert.deepEqual(of("gpt-4.1-mini"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("openai/o3"), ["chat", "tools", "structured-output", "images-in", "reasoning"]);
  assert.deepEqual(of("anthropic/claude-sonnet-4"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("text-embedding-3-small"), ["embedding"]);
  for (const id of ["gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025"]) {
    const entry = entryOf("google", { id });
    assert.equal(entry.enabled, false);
    assert.equal(serves(entry, "speech", ["live-voice"]), true);
    assert.equal(serves(entry, "speech"), false);
    assert.equal(serves(entry, "chat"), false);
  }
  const omni = entryOf("qwen", { id: "qwen3.8-omni-flash-realtime" });
  const interpret = entryOf("qwen", { id: "qwen3.8-livetranslate-flash-realtime" });
  assert.equal(omni.enabled || interpret.enabled, false);
  assert.equal(serves(omni, "speech", ["live-voice"]), true);
  assert.equal(serves(interpret, "speech", ["live-interpretation"]), true);
  assert.equal(serves(interpret, "speech", ["live-voice"]), false);
  assert.equal(serves(omni, "speech", ["live-interpretation"]), false);
  assert.equal(serves(omni, "speech"), false);
  assert.equal(serves(interpret, "chat"), false);
  assert.deepEqual(of("gemini-transcribe-live-1"), ["transcription", "streaming-transcription"]);
  assert.deepEqual(of("gemini-3.5-transcribe-live"), ["transcription", "streaming-transcription"]);
  assert.deepEqual(of("google/gemini-3.5-transcribe"), ["transcription"]);
  assert.deepEqual(of("whisper-1"), ["transcription"]);
  assert.deepEqual(of("qwen3-asr-flash"), ["transcription"]);
  assert.deepEqual(of("deepgram/nova-3"), ["transcription"]);
  assert.deepEqual(of("tts-1-hd"), ["speech"]);
  for (const id of ["gpt-4o-mini-tts", "gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "google/gemini-3.8-flash-tts", "microsoft/mai-voice-2.1-flash", "elevenlabs/eleven-v4-turbo", "fish-audio/s3-pro", "kokoro"]) {
    assert.deepEqual(of(id), ["speech"], id);
  }
  for (const id of ["gpt-image-1", "openai/dall-e-3", "imagen-4.0-generate-001", "stable-diffusion-3.5-large", "sdxl-turbo", "flux.1-schnell"]) assert.deepEqual(of(id), ["image"], id);
  // A chat model that also reads images is not one that draws them.
  assert.deepEqual(of("gemini-2.5-flash"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(of("deepseek-reasoner"), ["chat", "tools", "structured-output", "reasoning"]);
  assert.deepEqual(of("deepseek-chat"), ["chat", "tools", "structured-output"]);
  assert.deepEqual(of("qwen3.7-plus"), ["chat", "tools", "structured-output", "images-in"]);
  assert.deepEqual(capabilitiesOf({ id: "qwen3.7-plus", capabilities: ["chat"] }), ["chat"]);
  assert.deepEqual(of("qwen2.5-vl-72b-instruct"), ["chat", "images-in"]);
  assert.deepEqual(of("qwen2.5-0.5b-instruct"), ["chat", "tools", "structured-output"]);
  assert.deepEqual(of("qwen2.5:7b"), ["chat", "tools", "structured-output"]);
  assert.deepEqual(of("nomic-embed-text-v1.5"), ["embedding"]);
  assert.deepEqual(of("bge-m3"), ["embedding"]);
  assert.deepEqual(of("my-own-model"), ["chat"]);
  assert.deepEqual(of("gemini-embedding-001", { embeds: true }), ["embedding"]);
});

test("DeepSeek and modern enterprise model families declare tools and structured-output cleanly", () => {
  const deepseekChat = entryOf("c1", { id: "deepseek-chat" });
  const deepseekReasoner = entryOf("c1", { id: "deepseek-reasoner" });
  const deepseekR1 = entryOf("c1", { id: "deepseek/deepseek-r1" });
  for (const entry of [deepseekChat, deepseekReasoner, deepseekR1]) {
    assert.equal(serves(entry, "chat", ["tools"]), true, `${entry.model} serves tools`);
    assert.equal(serves(entry, "chat", ["structured-output"]), true, `${entry.model} serves structured-output`);
    assert.equal(serves(entry, "chat", ["tools", "structured-output"]), true, `${entry.model} serves tools + structured-output`);
  }
  assert.ok(deepseekReasoner.capabilities.includes("reasoning"));
  assert.ok(deepseekR1.capabilities.includes("reasoning"));

  for (const id of ["glm-4-plus", "chatglm3-6b", "kimi-k2", "moonshot-v1-8k", "doubao-pro-32k", "ep-20250101-abc", "minimax-01", "abab6.5s-chat", "llama-3.3-70b", "mistral-large", "mixtral-8x7b", "codestral-latest", "command-r-plus"]) {
    assert.deepEqual(capabilitiesOf({ id }), ["chat", "tools", "structured-output"], id);
  }
  assert.deepEqual(capabilitiesOf({ id: "grok-3" }), ["chat", "tools", "structured-output", "images-in"]);
});

test("supportsReasoningEffort and reasoningProviderOptions target supported families and never break DeepSeek", () => {
  assert.equal(supportsReasoningEffort("openai", "o1", ["chat", "reasoning"]), true);
  assert.equal(supportsReasoningEffort("openai", "o3-mini", ["chat", "reasoning"]), true);
  assert.equal(supportsReasoningEffort("openai", "gpt-5", ["chat", "reasoning"]), true);
  assert.equal(supportsReasoningEffort("openai", "gpt-4.1", ["chat", "tools"]), false);

  assert.equal(supportsReasoningEffort("anthropic", "claude-3-7-sonnet-20250219", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("anthropic", "claude-sonnet-4-20250514", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("anthropic", "claude-opus-4-20250514", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("anthropic", "claude-4-sonnet", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("anthropic", "claude-3-5-sonnet-20241022", ["chat", "tools"]), false);

  assert.equal(supportsReasoningEffort("google", "gemini-2.5-pro", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("google", "gemini-2.5-flash", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("google", "gemini-3-pro", ["chat", "tools"]), true);
  assert.equal(supportsReasoningEffort("google", "gemini-2.0-flash", ["chat", "tools"]), false);

  // DeepSeek direct switches models instead of accepting a reasoning effort parameter.
  assert.equal(supportsReasoningEffort("openai-compatible", "deepseek-chat", ["chat", "tools", "structured-output"]), false);
  assert.equal(supportsReasoningEffort("openai-compatible", "deepseek-reasoner", ["chat", "tools", "structured-output", "reasoning"]), false);
  assert.equal(supportsReasoningEffort("openai-compatible", "deepseek-r1", ["chat", "tools", "structured-output", "reasoning"]), false);
  assert.equal(supportsReasoningEffort("openai", "deepseek-reasoner", ["chat", "reasoning"]), false);
  assert.equal(supportsReasoningEffort("openai", "o3", ["embedding"]), false);

  assert.deepEqual(reasoningProviderOptions({ family: "openai" }, "o3", "high"), { openai: { reasoningEffort: "high" } });
  assert.equal(reasoningProviderOptions({ family: "openai" }, "o3", "off"), undefined);
  assert.deepEqual(reasoningProviderOptions({ family: "anthropic" }, "claude-sonnet-4", "off"), { anthropic: { thinking: { type: "disabled" } } });
  assert.deepEqual(reasoningProviderOptions({ family: "anthropic" }, "claude-sonnet-4", "low"), { anthropic: { thinking: { type: "enabled", budgetTokens: 2048 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "anthropic" }, "claude-sonnet-4", "medium"), { anthropic: { thinking: { type: "enabled", budgetTokens: 8192 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "anthropic" }, "claude-sonnet-4", "high"), { anthropic: { thinking: { type: "enabled", budgetTokens: 20480 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "google" }, "gemini-2.5-pro", "off"), { google: { thinkingConfig: { thinkingBudget: 0 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "google" }, "gemini-2.5-pro", "low"), { google: { thinkingConfig: { thinkingBudget: 2048 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "google" }, "gemini-2.5-pro", "medium"), { google: { thinkingConfig: { thinkingBudget: 8192 } } });
  assert.deepEqual(reasoningProviderOptions({ family: "google" }, "gemini-2.5-pro", "high"), { google: { thinkingConfig: { thinkingBudget: 24576 } } });
  const bailian = { family: "openai-compatible", preset: "qwen" } as const;
  assert.deepEqual(reasoningProviderOptions(bailian, "qwen3.7-plus", "off"), { connection: { enable_thinking: false } });
  assert.equal(reasoningProviderOptions(bailian, "qwen3.7-plus"), undefined);
  assert.equal(reasoningProviderOptions(bailian, "qwen3.7-plus", "high"), undefined);
  assert.equal(reasoningProviderOptions(bailian, "unlisted", "off"), undefined);
  assert.equal(reasoningProviderOptions({ family: "openai-compatible" }, "qwen3.7-plus", "off"), undefined);
  assert.equal(reasoningProviderOptions({ family: "openai-compatible", preset: "deepseek" }, "deepseek-reasoner", "high"), undefined);
  assert.equal(reasoningProviderOptions({ family: "openai-compatible", preset: "openrouter" }, "openai/o3", "high"), undefined);
  assert.equal(reasoningProviderOptions({ family: "deepl" }, "deepl-translation", "high"), undefined);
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
