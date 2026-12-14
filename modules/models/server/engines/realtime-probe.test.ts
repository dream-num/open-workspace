import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { acceptWebSocket } from "@open-workspace/server-core/websocket";
import { probeRealtimeVoice } from "./realtime-probe.testing.ts";

test("the isolated voice probe measures a spoken frame after session setup and rejects silent or failed responses", { timeout: 5000 }, async t => {
  const server = createServer();
  const events: string[] = [];
  let scenario: "reply" | "silence" | "failure" = "reply";
  const fixture = Buffer.alloc(4800);
  let stop: AbortController | undefined;
  server.on("upgrade", (request, socket, head) => {
    assert.equal(request.url, "/api/alpha/realtime?model=google%2Fgemini-3.8-live");
    assert.equal(request.headers.authorization, "Bearer test-only");
    const peer = acceptWebSocket(request, socket, head)!;
    const send = (type: string, fields = {}) => peer.send(JSON.stringify({ type, ...fields }));
    peer.on("message", data => {
      const event = JSON.parse(data);
      events.push(event.type);
      if (event.type === "session.update") {
        assert.equal(event.session.audio.input.turn_detection, null);
        assert.equal(event.session.audio.input.format.rate, 24000);
        send("session.updated");
      } else if (event.type === "input_audio_buffer.append") {
        assert.equal(Buffer.from(event.audio, "base64").length, 960);
        stop?.abort();
      } else if (event.type === "response.create") {
        send("response.output_audio.delta", { delta: fixture.toString("base64") });
        if (scenario === "failure") return send("error", { message: "private" });
        if (scenario === "reply") {
          send("response.output_audio.delta", { delta: Buffer.from([0, 4]).toString("base64") });
          send("response.output_audio_transcript.delta", { delta: "Five." });
        }
        send("response.done", { response: { status: "completed" } });
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = { family: "openai-compatible" as const, preset: "openrouter", key: "test-only", address: `http://127.0.0.1:${address.port}/api/v1` };
  const probe = () => probeRealtimeVoice(endpoint, "google/gemini-3.8-live", fixture, t.signal);
  const result = await probe();
  assert.ok(result.setupMs >= 0 && result.firstVoiceMs >= 0);
  assert.equal(result.transcript, "Five.");
  assert.deepEqual(events, ["session.update", ...Array(5).fill("input_audio_buffer.append"), "input_audio_buffer.commit", "response.create"]);
  for (scenario of ["silence", "failure"] as const) await assert.rejects(probe(), /Realtime probe failed/);
  await assert.rejects(probeRealtimeVoice({ ...endpoint, address: "http://example.invalid/api/v1" }, "google/gemini-3.8-live", fixture, t.signal), /HTTPS/);
  await assert.rejects(probeRealtimeVoice(endpoint, "google/gemini-3.8-live", fixture, AbortSignal.abort()), { name: "AbortError" });
  events.length = 0;
  stop = new AbortController();
  await assert.rejects(probeRealtimeVoice(endpoint, "google/gemini-3.8-live", fixture, stop.signal), /probe stopped/);
  assert.deepEqual(events, ["session.update", "input_audio_buffer.append"]);
});
