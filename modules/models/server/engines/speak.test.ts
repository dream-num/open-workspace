import assert from "node:assert/strict";
import { createServer } from "node:http";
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
    model: "gemini-3.1-flash-tts-preview",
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

test("Gemini streams stateless speech across SSE boundaries before the second audio event", { timeout: 5000 }, async (t) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1beta/interactions");
    assert.equal(req.headers["x-goog-api-key"], "fixture");
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    assert.equal(input.store, false);
    assert.equal(input.stream, true);
    assert.equal(input.generation_config.speech_config[0].voice, "Kore");
    assert.equal(input.input[0].content[0].text, "Hello");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(': keepalive\r\n\r\ndata: {"event_type":"step.delta","delta":{"type":"audio","data":"AQ');
    res.write('A="}}\r\n\r\n');
    await gate;
    res.end('data: {"event_type":"step.delta","delta":{"type":"audio","data":"AgA="}}\n\ndata: {"event_type":"interaction.completed"}\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { release(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const engine = synthesisEngineFor({ family: "google", address: `http://127.0.0.1:${address.port}/v1beta`, key: "fixture" });
  const stream = await engine.speakStream!({ model: "gemini-3.8-flash-lite-tts", text: "Hello", voice: "Kore", signal: t.signal, formats: ["pcm"] });
  const reader = stream.audio[Symbol.asyncIterator]();
  assert.equal(stream.sampleRate, 24000);
  assert.deepEqual([...(await reader.next()).value], [1, 0]);
  release();
  assert.deepEqual([...(await reader.next()).value], [2, 0]);
  assert.equal((await reader.next()).done, true);
});

test("Gemini falls back on a missing streaming route but never retries a permission refusal", async (t) => {
  const paths: string[] = [];
  let status = 404;
  const engine = synthesisEngineFor({ family: "google", address: "https://example.test" }, async url => {
    paths.push(String(url));
    if (String(url).endsWith("/interactions")) return Response.json({ error: "private detail" }, { status });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/l16", data: "AQA=" } }] } }] });
  });
  const request = { model: "gemini-3.8-flash-tts", text: "Hello", formats: ["pcm"] as const, signal: t.signal };
  const stream = await engine.speakStream!(request);
  const chunks = [];
  for await (const chunk of stream.audio) chunks.push(chunk);
  assert.deepEqual([...Buffer.concat(chunks)], [1, 0]);
  assert.equal(paths.length, 2);
  assert.match(paths[1], /:generateContent$/);
  status = 403;
  await assert.rejects(engine.speakStream!(request), { message: "The provider denied access (403)." });
  assert.equal(paths.length, 3);
});

test("Gemini rejects truncated or invalid audio without resubmitting the answer", async (t) => {
  for (const data of [
    '{"event_type":"step.delta","delta":{"type":"audio","data":"AQ=="}}',
    '{"event_type":"step.delta","delta":{"type":"audio","data":"AQA="}}',
    '{"event_type":"error","error":{"message":"sensitive detail"}}',
  ]) {
    let requests = 0;
    const engine = synthesisEngineFor({ family: "google", address: "https://example.test" }, async () => {
      requests++;
      return fetch("data:text/event-stream," + encodeURIComponent("data: " + data + "\n\n"));
    });
    const stream = await engine.speakStream!({ model: "gemini-3.8-flash-tts", text: "Hello", signal: t.signal, formats: ["pcm"] });
    await assert.rejects(async () => { for await (const _ of stream.audio) { /* drain */ } }, /valid audio stream/);
    assert.equal(requests, 1);
  }
});

test("private speech requests PCM for calls and wraps the same resampled audio as WAV for reading", async t => {
  const engine = synthesisEngineFor(
    { preset: "self-hosted", family: "openai-compatible", address: "http://127.0.0.1:3050/v1" },
    async (url, init) => {
      assert.equal(url, "http://127.0.0.1:3050/v1/audio/speech");
      assert.equal(JSON.parse(String(init?.body)).response_format, "pcm");
      return fetch(`data:audio/pcm;rate=44100;channels=1;base64,${Buffer.alloc(8820).toString("base64")}`);
    },
  );
  const request = { model: "sherpa-melo-tts", text: "Hello", signal: t.signal };
  const call = await engine.speakStream!({ ...request, formats: ["opus", "pcm"] });
  assert.equal(call.format, "pcm");
  assert.equal(call.sampleRate, 24000);
  for await (const _ of call.audio) { /* consume the response */ }
  const audio = await engine.speak(request);
  assert.equal(audio.mediaType, "audio/wav");
  assert.equal(pcmOf(audio.bytes)?.pcm.length, 4800);
  await assert.rejects(engine.speakStream!({ ...request, formats: ["opus"] }), /requested formats/);
});

test("OpenRouter call speech chooses PCM and preserves the duration of a 44.1 kHz voice", async () => {
  const samples = Buffer.alloc(4410 * 2);
  for (let i = 0; i < 4410; i++) samples.writeInt16LE(i, i * 2);
  const requests: string[] = [];
  const engine = synthesisEngineFor(
    { preset: "openrouter", family: "openai-compatible", address: "https://example.test" },
    async (_, init) => {
      requests.push(JSON.parse(String(init?.body)).response_format);
      return fetch(`data:audio/pcm;rate=44100;channels=1;base64,${samples.toString("base64")}`);
    },
  );
  const request = { model: "fish-audio/s2.1-pro", text: "Hello", signal: AbortSignal.timeout(5000) };
  const result = await engine.speakStream!({ ...request, formats: ["opus", "pcm"] });
  assert.equal(result.format, "pcm");
  assert.equal(result.sampleRate, 24_000);
  const chunks: Uint8Array[] = [];
  for await (const chunk of result.audio) chunks.push(chunk);
  const audio = Buffer.concat(chunks);
  assert.equal(audio.length, 2400 * 2);
  assert.equal(audio.readInt16LE(1200 * 2), 2205);
  await assert.rejects(
    engine.speakStream!({ ...request, formats: ["opus"] }),
    (error: unknown) => error instanceof ProviderFailure && error.kind === "refused",
  );
  assert.deepEqual(requests, ["pcm"]);
});

test("OpenRouter refuses stereo speech before the call can play it as mono", async () => {
  const engine = synthesisEngineFor(
    { preset: "openrouter", family: "openai-compatible", address: "https://example.test" },
    async () => fetch("data:audio/pcm;rate=44100;channels=2;base64,AAAAAA=="),
  );
  await assert.rejects(
    engine.speakStream!({ model: "voice", text: "Hello", formats: ["pcm"], signal: AbortSignal.timeout(5000) }),
    (error: unknown) => error instanceof ProviderFailure && error.kind === "failed",
  );
});
