import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import type { Calls } from "./calls.ts";
import type { SpeechEngine } from "./engines/index.ts";
import type { SynthesisEngine } from "./engines/speak.ts";
import { memoryModels } from "./memory.ts";
import { presetOf, presets } from "./presets.ts";
import { ProviderFailure, type FoundModel, type Provider } from "./providers/index.ts";
import { connectionStep, featuresStep, setupCapabilitiesOf, SPEECH_COMPATIBLE_PRESETS, speechStep, TTS_COMPATIBLE_PRESETS } from "./setup.ts";

const deploymentAdmin: ExecutionContext = {
  workspace: "org-1",
  role: "owner",
  actor: { id: "ada", name: "Ada", kind: "person" },
  scopes: ["read", "write", "admin"],
  channel: "page",
  requestId: "req-setup-1",
};

const orgAdminOnly: ExecutionContext = {
  ...deploymentAdmin,
  scopes: ["read", "write"],
};

function makeFixture(options: {
  listed?: FoundModel[];
  listError?: unknown;
  transcribe?: SpeechEngine["transcribe"];
  speak?: SynthesisEngine["speak"];
  nowStep?: number;
} = {}) {
  const repository = memoryModels();
  const secretsMap = new Map<string, string>();
  const secrets = {
    async write(value: string, reference?: string) {
      const ref = reference ?? `secret-${secretsMap.size + 1}`;
      if (value) secretsMap.set(ref, value);
      else secretsMap.delete(ref);
      return ref;
    },
    async read(reference: string) {
      return secretsMap.get(reference);
    },
  };
  const queued: string[] = [];
  const calls = { queue: (connection: { id: string }) => { queued.push(connection.id); } } as unknown as Calls;
  const published: Array<{ type: string; data: Record<string, unknown>; subject?: string }> = [];
  const events = {
    async publish(_ctx: ExecutionContext, type: string, data: Record<string, unknown>, meta?: { subject?: string }) {
      published.push({ type, data, subject: meta?.subject });
    },
  } as unknown as Events;

  let clock = 10_000;
  const now = () => {
    const current = clock;
    clock += options.nowStep ?? 125;
    return current;
  };

  const probeCalls: Array<{ model: string; pcmLength: number; allSilent: boolean; language?: string }> = [];
  const ttsProbeCalls: Array<{ model: string; text: string }> = [];
  const capabilities = setupCapabilitiesOf({
    repository,
    secrets,
    calls,
    events,
    now,
    providerFor: () => ({
      async listModels() {
        if (options.listError) throw options.listError;
        return options.listed ?? [{ id: "gpt-4.1" }, { id: "whisper-1" }, { id: "gpt-4o-mini-tts" }];
      },
      async generate() {
        return { text: "Hello from setup.", toolCalls: [], finish: "stop" as const, usage: {} };
      },
      async embed() {
        return { embeddings: [] };
      },
    }) as Provider,
    speechFor: () => ({
      streams: () => false,
      stream: () => { throw new Error("stream unused in setup probe"); },
      async transcribe(request) {
        assert.ok("pcm" in request, "setup probe must pass raw 16kHz mono PCM bytes");
        const allSilent = request.pcm.every((byte) => byte === 0);
        probeCalls.push({ model: request.model, pcmLength: request.pcm.byteLength, allSilent, language: request.language });
        if (options.transcribe) return options.transcribe(request);
        return { text: "" };
      },
    }),
    synthesisFor: () => ({
      async speak(request) {
        ttsProbeCalls.push({ model: request.model, text: request.text });
        if (options.speak) return options.speak(request);
        return { bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]), mediaType: "audio/wav" };
      },
    }),
  });

  const run = async <T,>(id: string, input: Record<string, unknown>, ctx: ExecutionContext = deploymentAdmin): Promise<T> => {
    const cap = capabilities.find((entry) => entry.definition.id === id);
    assert.ok(cap, `capability ${id} not found`);
    return (await cap.run(input, ctx)) as T;
  };

  return { repository, secretsMap, queued, published, probeCalls, ttsProbeCalls, run };
}

test("setup step declarations carry updated scopes and order (features before agent)", () => {
  assert.equal(connectionStep.order, 20);
  assert.equal(connectionStep.scope, "deployment");
  assert.equal(speechStep.order, 25);
  assert.equal(speechStep.scope, "deployment");
  assert.ok(speechStep.capabilities.includes("models.setup.connectspeech"));
  assert.equal(featuresStep.order, 30);
  assert.equal(featuresStep.scope, "organization");
  assert.equal(featuresStep.deployment, undefined);
});

test("models.setup.main persists reasoningEffort on the chat role binding", async () => {
  const { repository, published, run } = makeFixture();
  await repository.putConnection({
    id: "c1", name: "OpenAI", preset: "openai", private: false,
    limits: { concurrency: 4, timeoutMs: 30_000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada",
  });
  await repository.putModel({
    connection: "c1", model: "o3", name: "o3",
    capabilities: ["chat", "tools", "structured-output", "images-in", "reasoning"], corrected: false, enabled: true,
  });

  const result = await run<{ main: { model: string }; reasoningEffort?: string }>("models.setup.main", {
    main: { connection: "c1", model: "o3" },
    reasoningEffort: "high",
  });
  assert.equal(result.reasoningEffort, "high");
  const role = await repository.role("org-1", "chat");
  assert.equal(role?.model?.model, "o3");
  assert.equal(role?.reasoningEffort, "high");
  assert.ok(published.some((event) => event.type === "models.use.changed" && (event.data.fields as string[]).includes("reasoningEffort")));
});

test("models.setup.connectspeech rejects non-deployment admins and speech-incompatible presets without persisting anything", async () => {
  const { repository, secretsMap, run } = makeFixture();
  await assert.rejects(
    () => run("models.setup.connectspeech", { preset: "openai", key: "sk-test" }, orgAdminOnly),
    (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
  );
  for (const preset of ["anthropic", "deepseek", "google", "deepl"]) {
    await assert.rejects(
      () => run("models.setup.connectspeech", { preset, key: "sk-test" }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /\/audio\/transcriptions/.test(err.message),
    );
  }
  assert.deepEqual(await repository.connections(), []);
  assert.equal(secretsMap.size, 0);
});

test("models.setup.connectspeech fails cleanly and persists NOTHING when live transcription probe fails", async () => {
  const { repository, secretsMap, queued, probeCalls, run } = makeFixture({
    transcribe: async () => {
      throw new ProviderFailure("refused", "The provider did not accept the request (404).", { status: 404 });
    },
  });

  await assert.rejects(
    () => run("models.setup.connectspeech", { preset: "openai", key: "sk-live-secret" }),
    (err: unknown) => err instanceof WorkspaceError && err.code === "precondition_failed" && /Nothing was kept/.test(err.message) && /\/audio\/transcriptions/.test(err.message),
  );
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0]!.model, "whisper-1");
  assert.equal(probeCalls[0]!.pcmLength, 16_000);
  assert.equal(probeCalls[0]!.allSilent, true);
  assert.deepEqual(await repository.connections(), []);
  assert.deepEqual(await repository.models(), []);
  assert.deepEqual(await repository.defaults(), []);
  assert.equal(await repository.role("org-1", "transcription"), undefined);
  assert.equal(secretsMap.size, 0);
  assert.deepEqual(queued, []);
});

test("models.setup.connectspeech probes 0.5s silent 16kHz PCM, persists connection/models/default/role on success, and supports manual model ID", async () => {
  const auto = makeFixture({ listed: [{ id: "gpt-4.1" }, { id: "whisper-1" }] });
  const res = await auto.run<{
    connection: { id: string; name: string; preset: string; models: number };
    model: { connection: string; model: string };
    probe: { ok: boolean; latencyMs: number; transcript?: string };
  }>("models.setup.connectspeech", { preset: "openai", key: "sk-speech-key", language: "en-US" });

  assert.equal(res.connection.preset, "openai");
  assert.equal(res.model.model, "whisper-1");
  assert.equal(res.probe.ok, true);
  assert.equal(res.probe.latencyMs, 125);
  assert.equal(auto.probeCalls.length, 1);
  assert.equal(auto.probeCalls[0]!.pcmLength, 16_000);
  assert.equal(auto.probeCalls[0]!.language, "en-US");
  assert.equal((await auto.repository.connections()).length, 1);
  assert.equal((await auto.repository.defaults()).find((d) => d.kind === "transcription")?.model.model, "whisper-1");
  assert.equal((await auto.repository.role("org-1", "transcription"))?.model?.model, "whisper-1");
  assert.equal(auto.queued.length, 1);
  assert.equal(auto.published.filter((e) => e.type === "models.connection.changed").length, 2);
  assert.equal(auto.published.filter((e) => e.type === "models.use.changed").length, 1);

  // Manual model ID works even when a dedicated speech server does not expose /models (404), and marks transcription capability.
  const custom = makeFixture({
    listError: new ProviderFailure("refused", "The provider did not accept the request (404).", { status: 404 }),
    transcribe: async () => ({ text: "ok" }),
  });
  const manualRes = await custom.run<{
    connection: { id: string; models: number };
    model: { connection: string; model: string };
    probe: { ok: boolean; latencyMs: number; transcript?: string };
  }>("models.setup.connectspeech", {
    preset: "self-hosted",
    name: "Local Whisper",
    address: "http://127.0.0.1:8085/v1",
    model: "my-custom-stt-v1",
  });
  assert.equal(manualRes.model.model, "my-custom-stt-v1");
  assert.equal(manualRes.probe.ok, true);
  assert.equal(manualRes.probe.transcript, "ok");
  const savedModel = (await custom.repository.models(manualRes.connection.id)).find((m) => m.model === "my-custom-stt-v1");
  assert.ok(savedModel?.capabilities.includes("transcription"));
  assert.equal(savedModel?.corrected, true);
});

test("presets publish curated speechModels and ttsModels with recommended defaults for cloud presets", () => {
  assert.deepEqual([...SPEECH_COMPATIBLE_PRESETS].sort(), ["openai", "openai-compatible", "openrouter", "qwen", "self-hosted"]);
  assert.deepEqual([...TTS_COMPATIBLE_PRESETS].sort(), ["google", "openai", "openai-compatible", "openrouter", "self-hosted"]);
  assert.equal(presetOf("openai")?.speechModels?.find((m) => m.recommended)?.id, "gpt-4o-mini-transcribe");
  assert.equal(presetOf("openai")?.ttsModels?.find((m) => m.recommended)?.id, "gpt-4o-mini-tts");
  assert.equal(presetOf("google")?.ttsModels?.find((m) => m.recommended)?.id, "gemini-3.8-flash-tts");
  assert.equal(presetOf("openrouter")?.speechModels?.find((m) => m.recommended)?.id, "openai/gpt-4o-mini-transcribe");
  assert.equal(presetOf("openrouter")?.ttsModels?.find((m) => m.recommended)?.id, "google/gemini-3.8-flash-tts");
  assert.equal(presetOf("qwen")?.speechModels?.find((m) => m.recommended)?.id, "qwen3-asr-flash");
  // Generic OpenAI-compatible & self-hosted presets avoid forcing a recommended ID so auto-detect stays default.
  assert.equal(presetOf("openai-compatible")?.speechModels?.some((m) => m.recommended), false);
  assert.equal(presetOf("self-hosted")?.ttsModels?.some((m) => m.recommended), false);
  assert.ok(presets.every((p) => (p.speechModels ?? []).every((m) => m.id.trim().length > 0 && m.note.trim().length > 0)));
  assert.ok(presets.every((p) => (p.ttsModels ?? []).every((m) => m.id.trim().length > 0 && m.note.trim().length > 0)));
});

test("models.setup.connectspeech supports kind='speech' (TTS) with live probe and zero persistence on failure, and models.setup.speech sets speech role", async () => {
  const incompatible = makeFixture();
  for (const preset of ["anthropic", "deepseek", "qwen", "deepl"]) {
    await assert.rejects(
      () => incompatible.run("models.setup.connectspeech", { preset, kind: "speech", key: "sk-test" }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /text-to-speech/.test(err.message),
    );
  }

  const failing = makeFixture({
    speak: async () => { throw new ProviderFailure("refused", "The provider did not accept the request (404).", { status: 404 }); },
  });
  await assert.rejects(
    () => failing.run("models.setup.connectspeech", { preset: "google", kind: "speech", key: "gm-key", model: "gemini-3.8-flash-tts" }),
    (err: unknown) => err instanceof WorkspaceError && err.code === "precondition_failed" && /Nothing was kept/.test(err.message),
  );
  assert.equal(failing.ttsProbeCalls.length, 1);
  assert.equal(failing.ttsProbeCalls[0]!.model, "gemini-3.8-flash-tts");
  assert.deepEqual(await failing.repository.connections(), []);
  assert.equal(failing.secretsMap.size, 0);

  const okTts = makeFixture({
    listError: new ProviderFailure("refused", "Not found (404).", { status: 404 }),
  });
  const ttsRes = await okTts.run<{
    kind: string;
    connection: { id: string; preset: string };
    model: { connection: string; model: string };
    probe: { ok: boolean; latencyMs: number };
  }>("models.setup.connectspeech", { preset: "google", kind: "speech", key: "gm-key", model: "gemini-3.8-flash-tts" });
  assert.equal(ttsRes.kind, "speech");
  assert.equal(ttsRes.connection.preset, "google");
  assert.equal(ttsRes.model.model, "gemini-3.8-flash-tts");
  assert.equal(ttsRes.probe.ok, true);
  assert.equal((await okTts.repository.defaults()).find((d) => d.kind === "speech")?.model.model, "gemini-3.8-flash-tts");
  assert.equal((await okTts.repository.role("org-1", "speech"))?.model?.model, "gemini-3.8-flash-tts");

  // models.setup.speech confirms transcription + optional speech together, speech alone, and rejects empty input.
  const combined = makeFixture();
  await combined.repository.putConnection({
    id: "c1", name: "OpenAI", preset: "openai", private: false,
    limits: { concurrency: 4, timeoutMs: 30_000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada",
  });
  await combined.repository.putModel({ connection: "c1", model: "whisper-1", name: "whisper-1", capabilities: ["transcription"], corrected: false, enabled: true });
  await combined.repository.putModel({ connection: "c1", model: "gpt-4o-mini-tts", name: "gpt-4o-mini-tts", capabilities: ["speech"], corrected: false, enabled: true });

  await assert.rejects(
    () => combined.run("models.setup.speech", {}),
    (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
  );
  await combined.run("models.setup.speech", {
    model: { connection: "c1", model: "whisper-1" },
    speech: { connection: "c1", model: "gpt-4o-mini-tts" },
  });
  assert.equal((await combined.repository.role("org-1", "transcription"))?.model?.model, "whisper-1");
  assert.equal((await combined.repository.role("org-1", "speech"))?.model?.model, "gpt-4o-mini-tts");
});
