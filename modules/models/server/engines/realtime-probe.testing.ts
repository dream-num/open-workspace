import { setTimeout as wait } from "node:timers/promises";
import { ProviderFailure, type Endpoint } from "../providers/index.ts";
import { liveSocket } from "./live-socket.ts";

/**
 * Isolated OpenRouter speech-to-speech measurement. Supply only a short synthetic
 * question in mono PCM16LE at 24 kHz. No output is sent to a meeting. A native
 * model's speech cannot bypass a host's tool, disclosure or audience checks.
 */
export async function probeRealtimeVoice(endpoint: Endpoint, model: "google/gemini-3.8-live" | "openai/gpt-realtime-2.1", pcm: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  if (endpoint.preset !== "openrouter" || !pcm.length || pcm.length % 2 || pcm.length > 5 * 24_000 * 2) {
    throw new ProviderFailure("refused", "Use an OpenRouter connection and up to five seconds of synthetic PCM.");
  }
  const start = performance.now();
  const socket = liveSocket(endpoint, model);
  type Measurement = { setupMs: number; firstVoiceMs: number; transcript: string };
  let resolve!: (value: Measurement) => void;
  let reject!: (error: ProviderFailure) => void;
  const result = new Promise<Measurement>((done, failed) => { resolve = done; reject = failed; });
  let sentAt: number | undefined;
  let firstVoiceMs: number | undefined;
  let transcript = "";
  let setupMs: number | undefined;
  const stop = new AbortController();
  const input = AbortSignal.any([signal, stop.signal]);
  const abort = () => {
    if (sentAt !== undefined && socket.readyState === WebSocket.OPEN) send({ type: "response.cancel" });
    reject(new ProviderFailure("aborted", "Realtime probe stopped."));
  };
  const fail = () => reject(new ProviderFailure("failed", "Realtime probe failed or the workspace lacks preview access."));
  const send = (event: object) => socket.send(JSON.stringify(event));
  // Pace synthetic input like RTC. Never queue the rest of the microphone
  // after a hangup or count microphone duration as response latency.
  async function feed() {
    const began = performance.now();
    const bytesPerMs = 24 * 2;
    const frame = 20 * bytesPerMs;
    for (let i = 0; i < pcm.length; i += frame) {
      const chunk = pcm.subarray(i, i + frame);
      const due = began + (i + chunk.length) / bytesPerMs;
      await wait(Math.max(0, due - performance.now()), undefined, { signal: input });
      input.throwIfAborted();
      send({ type: "input_audio_buffer.append", audio: Buffer.from(chunk).toString("base64") });
    }
    sentAt = performance.now();
    send({ type: "input_audio_buffer.commit" });
    send({ type: "response.create" });
  }
  signal.addEventListener("abort", abort, { once: true });
  socket.onerror = fail;
  socket.onclose = fail;
  socket.onopen = () => {
    const format = { type: "audio/pcm", rate: 24_000 };
    send({
      type: "session.update",
      session: {
        type: "realtime", output_modalities: ["audio"],
        instructions: "Answer the question in a few words in the speaker's language.",
        audio: { input: { format, turn_detection: null }, output: { format } },
      },
    });
  };
  socket.onmessage = ({ data }) => {
    if (input.aborted) return;
    try {
      const event = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      if (event.type === "error") return fail();
      if (event.type === "session.updated" && setupMs === undefined) {
        setupMs = performance.now() - start;
        void feed().catch(fail);
      } else if (sentAt !== undefined && event.type === "response.output_audio.delta" && firstVoiceMs === undefined) {
        const audio = Buffer.from(event.delta, "base64");
        if (audio.length % 2) return fail();
        for (let offset = 0; offset < audio.length; offset += 2) {
          if (Math.abs(audio.readInt16LE(offset)) > 400) {
            firstVoiceMs = performance.now() - sentAt;
            break;
          }
        }
      } else if (event.type === "response.output_audio_transcript.delta" && typeof event.delta === "string") {
        transcript += event.delta;
      } else if (event.type === "response.done") {
        if (setupMs === undefined || sentAt === undefined || firstVoiceMs === undefined || event.response?.status !== "completed") return fail();
        resolve({ setupMs, firstVoiceMs, transcript });
      }
    } catch {
      fail();
    }
  };
  try {
    return await result;
  } finally {
    stop.abort();
    signal.removeEventListener("abort", abort);
    socket.close();
  }
}
