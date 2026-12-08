import assert from "node:assert/strict";
import { test } from "node:test";
import { pcmOf, wavOf } from "./audio.ts";
import { synthesisEngineFor } from "./speak.ts";
import { ProviderFailure } from "../providers/index.ts";

test("synthesisEngineFor synthesizes Google Gemini native TTS from raw 24kHz PCM and WAV payloads", async () => {
  const rawPcm = new Uint8Array(4800); // 0.1 s of 24 kHz mono 16-bit LE PCM
  for (let i = 0; i < rawPcm.length; i++) rawPcm[i] = i & 0xff;
  const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

  const engine = synthesisEngineFor(
    { preset: "google", family: "google", address: "https://generativelanguage.googleapis.com/v1beta", key: "gm-test-key" },
    async (input, init) => {
      requests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: "audio/L16;codec=pcm;rate=24000",
                data: Buffer.from(rawPcm).toString("base64"),
              },
            }],
          },
        }],
      });
    },
  );

  const spoken = await engine.speak({ model: "gemini-3.8-flash-tts", text: "Hello from Gemini.", signal: new AbortController().signal });
  assert.equal(spoken.mediaType, "audio/wav");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent");
  assert.equal(requests[0]!.headers["x-goog-api-key"], "gm-test-key");
  const genCfg = requests[0]!.body.generationConfig as {
    responseModalities: string[];
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } };
  };
  assert.deepEqual(genCfg.responseModalities, ["AUDIO"]);
  assert.equal(genCfg.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Zephyr");

  const unpacked = pcmOf(spoken.bytes);
  assert.ok(unpacked, "returned bytes form a valid WAV container");
  assert.equal(unpacked.sampleRate, 24_000);
  assert.deepEqual(unpacked.pcm, rawPcm);

  // Streaming extracts raw 24 kHz PCM when pcm format is requested, and refuses unsupported formats.
  const streamed = await engine.speakStream!({
    model: "gemini-3.8-flash-lite-tts",
    text: "Stream test.",
    voice: "Kore",
    formats: ["opus", "pcm"],
    signal: new AbortController().signal,
  });
  assert.equal(streamed.format, "pcm");
  assert.equal(streamed.sampleRate, 24_000);
  const chunks: Uint8Array[] = [];
  for await (const chunk of streamed.audio) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(rawPcm));

  await assert.rejects(
    () => engine.speakStream!({ model: "gemini-3.8-flash-tts", text: "No pcm", formats: ["opus"], signal: new AbortController().signal }),
    (err: unknown) => err instanceof ProviderFailure && err.kind === "refused",
  );

  // Pre-wrapped WAV responses from Gemini 3.8 pass through without double headers.
  const preWav = wavOf(rawPcm, 24_000);
  const wavEngine = synthesisEngineFor(
    { preset: "google", family: "google", address: "https://generativelanguage.googleapis.com/v1beta", key: "gm-test-key" },
    async () => Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from(preWav).toString("base64") } }] } }],
    }),
  );
  const wavResult = await wavEngine.speak({ model: "gemini-3.8-flash-tts", text: "Pre-wrapped WAV.", signal: new AbortController().signal });
  assert.equal(wavResult.mediaType, "audio/wav");
  assert.deepEqual(wavResult.bytes, preWav);
});

test("synthesisEngineFor reports Google HTTP failures and rejects unsupported families", async () => {
  const failing = synthesisEngineFor(
    { preset: "google", family: "google", address: "https://generativelanguage.googleapis.com/v1beta", key: "bad" },
    async () => new Response("unauthorized", { status: 401 }),
  );
  await assert.rejects(
    () => failing.speak({ model: "gemini-3.8-flash-tts", text: "Hi", signal: new AbortController().signal }),
    (err: unknown) => err instanceof ProviderFailure && err.status === 401,
  );

  const anthropic = synthesisEngineFor({ preset: "anthropic", family: "anthropic", address: "https://api.anthropic.com/v1", key: "sk" });
  await assert.rejects(
    () => anthropic.speak({ model: "claude-sonnet-4", text: "Hi", signal: new AbortController().signal }),
    (err: unknown) => err instanceof ProviderFailure && err.kind === "refused" && /Google Gemini/.test(err.message),
  );
});
