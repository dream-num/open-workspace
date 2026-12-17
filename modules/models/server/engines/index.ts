import { transcriptMarks, type PassageEvidence } from "@open-workspace/core/call-artifacts";
import type { TranscriptResult } from "@open-workspace/server-core/models";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { transcriptionSocket } from "./live-socket.ts";
import { createOpenAI } from "@ai-sdk/openai";
import { experimental_streamTranscribe as streamTranscribe, transcribe } from "ai";
import { failureOf, ProviderFailure, type Endpoint } from "../providers/index.ts";
import type { ModelEntry } from "../repository.ts";
import { transcribeQwen } from "./qwen-asr.ts";
import { geminiLiveTranscriber, qwenAsr, scribeRealtime } from "../catalog.ts";
import { liveTranscription } from "./live-transcription.ts";
import { resampler, secondsOf, wavOf } from "./audio.ts";

/*
 * The speech engines (docs/design/voice-input.md, section 4): what turns audio into text, one adapter per kind of
 * service, behind one interface. With `providers/`, the only place that imports the Vercel AI SDK (decision 0018).
 *
 * - Gemini Live transcription on a direct Google connection consumes the original 16 kHz PCM.
 * - OpenAI's realtime transcription: a WebSocket session with a streaming transcription model, its turn detection
 *   off, since the page decides when an utterance ends. Words arrive while the person speaks.
 * - Any OpenAI-compatible `/audio/transcriptions`: the whole audio as a WAV file, the text at the end. Groq, a
 *   company's own Whisper servers and many providers' compatible endpoints speak it.
 *
 * A connection's key goes to its own address and nowhere else, and never to a page: audio reaches a provider only
 * through here (decision 0025). No engine keeps audio.
 */

/** The audio every engine is handed: 16-bit little-endian PCM, mono, at this rate. */
export const ENGINE_RATE = 16_000;
/** The rate OpenAI's realtime sessions take PCM at. */
const REALTIME_RATE = 24_000;

export interface SpeechRequest {
  model: string;
  /** Bound a new socket's handshake so an admitted fallback still has time. */
  setupTimeoutMs?: number;
  /** A language tag; engines are given its language alone (`zh` of `zh-CN`). */
  language?: string;
  /** Names and terms likely to be said, for engines that take them. */
  hints?: string[];
  signal: AbortSignal;
}

export interface SpeechEvent { type: "partial" | "final"; segment: number; text: string; start?: number; end?: number }

/** A stream in both directions: audio in, text out. `events` ends after the last final, once `end` was called. */
export interface SpeechStream {
  write(pcm: Uint8Array): void;
  end(): void;
  events: AsyncIterable<SpeechEvent>;
}

export interface SpeechEngine {
  /** Whether the model gives words while audio arrives; otherwise the text comes at the end. */
  streams(model: Pick<ModelEntry, "capabilities" | "model">): boolean;
  /** The text of a whole recording: PCM at `ENGINE_RATE`, or a file as it was recorded, whose length the engine may tell. */
  transcribe(request: SpeechRequest & ({ pcm: Uint8Array } | { file: Uint8Array; live?: boolean })): Promise<TranscriptResult>;
  /** Setup may reject before audio is sent. Later failures terminate the event stream. */
  stream(request: SpeechRequest): SpeechStream | Promise<SpeechStream>;
}

/** A file-only engine keeps the input in memory while its caller holds the queue slot. */
export function bufferedSpeech(engine: SpeechEngine, request: SpeechRequest): SpeechStream {
  const parts: Uint8Array[] = [];
  let finish!: () => void;
  const ended = new Promise<void>(resolve => { finish = resolve; });
  const stop = () => { parts.length = 0; finish(); };
  request.signal.addEventListener("abort", stop, { once: true });
  if (request.signal.aborted) stop();
  async function* events(): AsyncGenerator<SpeechEvent> {
    try {
      await ended;
      request.signal.throwIfAborted();
      const pcm = Buffer.concat(parts);
      parts.length = 0;
      if (!pcm.length) return;
      const result = await engine.transcribe({ ...request, pcm });
      if (result.text.trim()) yield { type: "final", segment: 0, text: result.text };
    } finally {
      request.signal.removeEventListener("abort", stop);
      parts.length = 0;
    }
  }
  return { write: pcm => { if (!request.signal.aborted) parts.push(pcm); }, end: finish, events: events() };
}

const trimmed = (address: string) => address.replace(/\/+$/, "");
const languageOf = (tag: string | undefined) => tag?.split("-")[0].toLowerCase();

function passageEvidence(part: Record<string, unknown>, model: string): PassageEvidence | undefined {
  const reported = part.marks;
  const marks = Array.isArray(reported) ? transcriptMarks.filter(mark => reported.includes(mark)) : [];
  // Numeric segments may report Whisper scores. Diarized segments with string IDs do not use those fields.
  const whisper: NonNullable<PassageEvidence["whisper"]> = {};
  if (typeof part.id === "number") {
    if (typeof part.avg_logprob === "number" && Number.isFinite(part.avg_logprob) && part.avg_logprob <= 0) whisper.avg_logprob = part.avg_logprob;
    if (typeof part.no_speech_prob === "number" && part.no_speech_prob >= 0 && part.no_speech_prob <= 1) whisper.no_speech_prob = part.no_speech_prob;
  }
  if (!marks.length && !Object.keys(whisper).length) return;
  return { model, ...(marks.length && { marks }), ...(Object.keys(whisper).length && { whisper }) };
}

/** Attach provider metadata only to its exact SDK passage. Anonymous voice numbers are local to this microphone. */
function recordingSegments(answer: Awaited<ReturnType<typeof transcribe>>, model: string, original?: Record<string, unknown>[]) {
  const response = answer.responses.at(-1);
  const body = response && "body" in response ? response.body : undefined;
  const native = original ?? (body && typeof body === "object" && "segments" in body && Array.isArray(body.segments) ? body.segments : []);
  const voices = new Map<string | number, number>();
  return answer.segments.map((part, i) => {
    const { startSecond: start, endSecond: end, text } = part;
    const raw = native[i];
    if (raw?.start !== start || raw?.end !== end || raw?.text !== text) return { start, end, text };
    const language = typeof raw.language === "string" ? canonicalize(raw.language) : undefined;
    const reported = raw.speaker ?? (original ? raw.speaker_label : undefined);
    const label = typeof reported === "string" ? reported.trim() : reported;
    let speaker: number | undefined;
    if ((typeof label === "string" && label.length > 0 && label.length <= 256 && label.toLowerCase() !== "unknown")
        || (typeof label === "number" && Number.isSafeInteger(label) && label >= 0)) {
      speaker = voices.get(label) ?? voices.size + 1;
      voices.set(label, speaker);
    }
    const evidence = passageEvidence(raw, model);
    return { start, end, text, ...(evidence && { evidence }), ...(language && { language }), ...(speaker && { speaker }) };
  });
}

// OpenRouter can return timed segments with no Whisper scores or speaker. The OpenAI SDK
// accepts those bounds in its diarized segment shape. An empty speaker stays unassigned.
async function openRouterRecording(send: typeof fetch, input: Parameters<typeof fetch>[0], init: RequestInit | undefined, keep: (segments: Record<string, unknown>[]) => void): Promise<Response> {
  const response = await send(input, init);
  if (!response.ok) return response;
  const body = await response.json();
  if (body && typeof body === "object" && "segments" in body && Array.isArray(body.segments)) {
    keep(body.segments);
    body.segments = body.segments.map((part: Record<string, unknown>) => {
      if (!part || typeof part.id !== "number" || "type" in part) return part;
      if (["seek", "tokens", "temperature", "avg_logprob", "compression_ratio", "no_speech_prob"].every(key => key in part)) return part;
      const speaker = typeof part.speaker === "number" && Number.isSafeInteger(part.speaker) && part.speaker >= 0 ? String(part.speaker) : part.speaker ?? "";
      return { ...part, type: "transcript.text.segment", id: String(part.id), speaker };
    });
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return Response.json(body, { status: response.status, headers });
}

export function speechEngineFor(endpoint: Endpoint): SpeechEngine {
  const speaks = endpoint.family === "openai" || endpoint.family === "openai-compatible";
  const model = (id: string, send?: typeof fetch) => createOpenAI({
    baseURL: trimmed(endpoint.address), apiKey: endpoint.key ?? "", fetch: send ?? endpoint.transport?.send,
    ...(endpoint.transport && { webSocket: transcriptionSocket(endpoint.transport) }),
  }).transcription(id);
  const refuse = () => new ProviderFailure("refused", "This kind of connection offers no speech recognition the workspace can call: use an OpenAI or OpenAI-compatible one.");

  const scribe = (id: string) => endpoint.preset === "openrouter" && id === scribeRealtime;
  const engine: SpeechEngine = {
    streams: (entry) => entry.capabilities.includes("streaming-transcription") &&
      (endpoint.family === "openai" || scribe(entry.model) || (endpoint.family === "google" && geminiLiveTranscriber.test(entry.model))),

    async transcribe(request) {
      if (scribe(request.model)) throw new ProviderFailure("refused", "Scribe Realtime only accepts live audio.");
      if (!speaks) throw refuse();
      const language = languageOf(request.language);
      const openRouter = "file" in request && endpoint.preset === "openrouter";
      // Live captions need only words. Some low-latency endpoints reject recording timestamps.
      const live = openRouter && request.live;
      const options = { ...(language ? { language } : {}), ...(request.hints?.length ? { prompt: request.hints.join(", ") } : {}),
        ...(openRouter && { responseFormat: live ? "json" as const : "verbose_json" as const }) };
      let original: Record<string, unknown>[] | undefined;
      const send: typeof fetch | undefined = openRouter && !live ? (url, init) => openRouterRecording(endpoint.transport?.send ?? fetch, url, init, segments => { original = segments; }) : undefined;
      try {
        const audio = "pcm" in request ? wavOf(request.pcm, ENGINE_RATE) : request.file;
        if (endpoint.preset === "qwen" && qwenAsr.test(request.model)) return await transcribeQwen(endpoint, request, audio, language);
        const answer = await transcribe({
          model: model(request.model, send), audio, maxRetries: 0, abortSignal: request.signal,
          ...("file" in request && !live ? { timestampGranularities: ["segment" as const] } : {}),
          ...(Object.keys(options).length ? { providerOptions: { openai: options } } : {}),
        });
        const segments = "file" in request && !live ? recordingSegments(answer, request.model, original) : [];
        return { text: answer.text, ...(segments.length ? { segments } : {}), ...(answer.language ? { language: answer.language } : {}), ...(answer.durationInSeconds !== undefined ? { seconds: answer.durationInSeconds } : {}) };
      } catch (error) {
        throw failureOf(error, request.signal);
      }
    },

    stream(request) {
      if (scribe(request.model)) return liveTranscription(endpoint, request, "scribe");
      if (endpoint.family === "google" && geminiLiveTranscriber.test(request.model)) return liveTranscription(endpoint, request, "gemini");
      if (!speaks) throw refuse();
      let audio!: ReadableStreamDefaultController<Uint8Array>;
      let open = true;
      const resample = resampler(ENGINE_RATE, REALTIME_RATE);
      const language = languageOf(request.language);
      const result = streamTranscribe({
        model: model(request.model), audio: new ReadableStream<Uint8Array>({ start(controller) { audio = controller; } }),
        inputAudioFormat: { type: "audio/pcm", rate: REALTIME_RATE }, abortSignal: request.signal,
        ...(language ? { providerOptions: { openai: { language } } } : {}),
      });
      async function* events(): AsyncGenerator<SpeechEvent> {
        // One segment at a time: deltas add to its text until its final comes.
        let segment = 0;
        let text = "";
        try {
          for await (const part of result.fullStream) {
            if (part.type === "transcript-delta") {
              text += part.delta;
              yield { type: "partial", segment, text };
            } else if (part.type === "transcript-partial") {
              text = part.text;
              yield { type: "partial", segment, text };
            } else if (part.type === "transcript-final") {
              yield {
                type: "final", segment, text: part.text,
                ...(part.startSecond !== undefined ? { start: Math.round(part.startSecond * 1000) } : {}), ...(part.endSecond !== undefined ? { end: Math.round(part.endSecond * 1000) } : {}),
              };
              segment += 1;
              text = "";
            } else if (part.type === "error") {
              throw part.error;
            }
          }
        } catch (error) {
          throw failureOf(error, request.signal);
        } finally {
          open = false;
        }
      }
      return {
        write(pcm) { if (open) audio.enqueue(resample(pcm)); },
        end() { if (open) { open = false; audio.close(); } },
        events: events(),
      };
    },
  };
  return engine;
}

export { secondsOf };
