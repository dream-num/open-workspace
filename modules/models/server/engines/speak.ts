import { createOpenAI } from "@ai-sdk/openai";
import { experimental_generateSpeech as generateSpeech } from "ai";
import type { SpokenFormat } from "@open-workspace/server-core/models";
import { failureOf, ProviderFailure, retryAfterOf, type Endpoint } from "../providers/index.ts";
import { pcmOf, resampler, wavOf } from "./audio.ts";

/*
 * The engines that read text aloud (V5, MA3; docs/design/voice-input.md, sections 4 and 7; docs/design/agent-host.md,
 * section 3): speech synthesis, the other way round from index.ts. Supports OpenAI and OpenAI-compatible
 * `/audio/speech` endpoints (including OpenRouter's unified speech endpoint) as well as Google Gemini's native
 * `:generateContent` audio modality (`responseModalities: ["AUDIO"]`). A connection's key goes to its own address
 * and nowhere else, and never to a page; the text reaches a provider only through here. No engine keeps the text
 * or the audio.
 *
 * `speak` answers one whole file in memory (V5). `speakStream` asks `/audio/speech` for `opus` or `pcm` directly
 * over `fetch` (or streams PCM from Gemini Interactions on supported models) and yields bytes as they arrive, so a call's agent starts speaking
 * without waiting for the whole utterance (MA3; AGH-120, AGH-300).
 */

export interface SynthesisRequest {
  model: string;
  /** Plain text, already cut to what is read at once. */
  text: string;
  /** A voice selected by the caller or organization, by its name at the provider. */
  voice?: string;
  signal: AbortSignal;
}

export interface SynthesisStreamRequest extends SynthesisRequest {
  /** Formats the caller can carry, in order of preference (`opus` is Ogg Opus, `pcm` is 16-bit LE mono PCM). */
  formats: readonly SpokenFormat[];
  /** Optional language tag for providers that accept it. */
  language?: string;
}

export interface SynthesisStreamResult {
  format: SpokenFormat;
  /** For `pcm`: the sample rate in Hz (24 kHz for OpenAI's `/audio/speech`). */
  sampleRate?: number;
  audio: AsyncIterable<Uint8Array>;
}

export interface SynthesisEngine {
  /** The text as speech: a whole file in memory, with its media type. */
  speak(request: SynthesisRequest): Promise<{ bytes: Uint8Array; mediaType: string }>;
  /** The text as streamed speech: bytes as they arrive, in the first requested format the provider supports. */
  speakStream?(request: SynthesisStreamRequest): Promise<SynthesisStreamResult>;
}

/** OpenAI `/audio/speech` `pcm` output is 16-bit signed little-endian mono at 24 kHz. */
export const OPENAI_PCM_RATE = 24_000;

const trimmed = (address: string) => address.replace(/\/+$/, "");

function httpFailure(response: Response): ProviderFailure {
  const status = response.status;
  if (status === 429) {
    const headers: Record<string, string | undefined> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return new ProviderFailure("rate_limited", "The provider is rate-limiting this model.", { status, retryAfterMs: retryAfterOf(headers) });
  }
  if (status === 401) return new ProviderFailure("refused", "The provider refused the key (401).", { status });
  if (status === 403) return new ProviderFailure("refused", "The provider denied access (403).", { status });
  if (status >= 400 && status < 500) return new ProviderFailure("refused", `The provider did not accept the request (${status}).`, { status });
  return new ProviderFailure("failed", `The provider failed (${status}).`, { status, temporary: status >= 500 });
}

function parsePcmRate(mimeType: string | undefined): number {
  const match = mimeType && /(?:^|;)\s*rate\s*=\s*(\d+)/i.exec(mimeType);
  const parsed = match ? Number(match[1]) : OPENAI_PCM_RATE;
  return Number.isInteger(parsed) && parsed >= 8000 && parsed <= 192_000 ? parsed : OPENAI_PCM_RATE;
}

/** Synthesizes audio via Google Gemini `:generateContent` with `responseModalities: ["AUDIO"]`. */
async function googleGenerateAudio(
  endpoint: Endpoint,
  request: SynthesisRequest,
  send: typeof fetch,
): Promise<{ wav: Uint8Array; pcm: Uint8Array; sampleRate: number }> {
  const modelName = request.model.replace(/^models\//, "");
  const url = `${trimmed(endpoint.address)}/models/${encodeURIComponent(modelName)}:generateContent`;
  let response: Response;
  try {
    response = await send(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(endpoint.key ? { "x-goog-api-key": endpoint.key } : {}),
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: request.text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: request.voice ?? "Zephyr",
              },
            },
          },
        },
      }),
      signal: request.signal,
    });
  } catch (error) {
    throw failureOf(error, request.signal);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw httpFailure(response);
  }
  const body = await response.json() as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
        }>;
      };
    }>;
  };
  const parts = body.candidates?.flatMap((candidate) => candidate.content?.parts ?? []) ?? [];
  const audioPart = parts.find((part) => part.inlineData?.data || part.inline_data?.data);
  const encoded = audioPart?.inlineData?.data ?? audioPart?.inline_data?.data;
  const mimeType = audioPart?.inlineData?.mimeType ?? audioPart?.inline_data?.mime_type;
  if (!encoded) throw new ProviderFailure("failed", "The provider answered without audio.");
  const raw = new Uint8Array(Buffer.from(encoded, "base64"));
  if (!raw.byteLength) throw new ProviderFailure("failed", "The provider answered without audio.");
  const parsedWav = pcmOf(raw);
  if (parsedWav) {
    return { wav: raw, pcm: parsedWav.pcm, sampleRate: parsedWav.sampleRate };
  }
  const sampleRate = parsePcmRate(mimeType);
  return { wav: wavOf(raw, sampleRate), pcm: raw, sampleRate };
}

/** Google Interactions streams 24 kHz mono PCM in server-sent events. Keep one event in memory. */
async function* geminiPcm(response: Response, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const invalid = () => new ProviderFailure("failed", "Gemini did not complete a valid audio stream.");
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let scan = 0;
  let received = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const separator = /\r?\n\r?\n/g;
        separator.lastIndex = scan;
        const boundary = separator.exec(buffer);
        if (!boundary) {
          scan = Math.max(0, buffer.length - 3);
          break;
        }
        scan = 0;
        const data = buffer.slice(0, boundary.index).split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (!data) continue;
        if (data === "[DONE]" && received) return;
        const event = JSON.parse(data);
        if (event.error || event.event_type === "error" || event.interaction?.status === "failed") throw invalid();
        if (event.event_type === "interaction.completed" && received) return;
        if (event.event_type !== "step.delta" || event.delta?.type !== "audio") continue;
        const encoded = event.delta.data;
        if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid();
        const pcm = Buffer.from(encoded, "base64");
        if (!pcm.length || pcm.length % 2 || pcm.toString("ascii", 0, 4) === "RIFF") throw invalid();
        received = true;
        yield pcm;
      }
      // A missing SSE boundary must not bypass the model service's stream limit.
      if (buffer.length > 28 * 1024 * 1024) throw invalid();
    }
    // A transport EOF without a completion event may have clipped the answer.
    throw invalid();
  } catch (error) {
    throw failureOf(error, signal);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function googleStream(endpoint: Endpoint, request: SynthesisStreamRequest, send: typeof fetch): Promise<SynthesisStreamResult | undefined> {
  const model = request.model.replace(/^models\//, "");
  if (!/^gemini-3\.8-flash(?:-lite)?-tts$/.test(model)) return;
  let response: Response;
  try {
    response = await send(`${trimmed(endpoint.address)}/interactions`, {
      method: "POST", redirect: "error", signal: request.signal,
      headers: { "content-type": "application/json", "x-goog-api-key": endpoint.key ?? "" },
      body: JSON.stringify({
        model, stream: true, store: false,
        input: [{ type: "user_input", content: [{ type: "text", text: request.text }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: request.voice ?? "Zephyr" }] },
      }),
    });
  } catch (error) {
    throw failureOf(error, request.signal);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // An older gateway may only expose generateContent. Never retry after audio has started.
    if (response.status === 404 || response.status === 405) return;
    throw httpFailure(response);
  }
  return { format: "pcm", sampleRate: OPENAI_PCM_RATE, audio: geminiPcm(response, request.signal) };
}

export function synthesisEngineFor(endpoint: Endpoint, send: typeof fetch = endpoint.transport?.send ?? fetch): SynthesisEngine {
  const google = endpoint.family === "google";
  const speaks = endpoint.family === "openai" || endpoint.family === "openai-compatible" || google;
  const isGeminiTts = (model: string) => endpoint.preset === "openrouter" && /^google\/gemini-.*-tts(?:[-:]|$)/.test(model);
  const unsupported = () => new ProviderFailure("refused", "This kind of connection offers no speech synthesis the workspace can call: use an OpenAI, Google Gemini, or OpenAI-compatible one.");
  const localVoice = (model: string) => speaks && !google && model === "sherpa-melo-tts";
  const engine: SynthesisEngine = {
    async speak(request) {
      if (localVoice(request.model)) {
        const stream = await engine.speakStream!({ ...request, formats: ["pcm"] });
        const chunks: Uint8Array[] = [];
        for await (const chunk of stream.audio) chunks.push(chunk);
        return { bytes: wavOf(Buffer.concat(chunks), OPENAI_PCM_RATE), mediaType: "audio/wav" };
      }
      if (!speaks) throw unsupported();
      if (google) {
        const result = await googleGenerateAudio(endpoint, request, send);
        return { bytes: result.wav, mediaType: "audio/wav" };
      }
      try {
        // OpenRouter's Gemini speech models offer PCM and WAV. WAV carries the header a browser needs.
        const gemini = isGeminiTts(request.model);
        const answer = await generateSpeech({
          model: createOpenAI({ fetch: send, baseURL: trimmed(endpoint.address), apiKey: endpoint.key ?? "" }).speech(request.model),
          text: request.text, voice: request.voice ?? (gemini ? "Zephyr" : "alloy"), outputFormat: gemini ? "wav" : "mp3",
          maxRetries: 0, abortSignal: request.signal,
        });
        return { bytes: answer.audio.uint8Array, mediaType: answer.audio.mediaType || (gemini ? "audio/wav" : "audio/mpeg") };
      } catch (error) {
        throw failureOf(error, request.signal);
      }
    },

    async speakStream(request) {
      if (!speaks) throw unsupported();
      if (google) {
        if (!request.formats.includes("pcm")) {
          throw new ProviderFailure("refused", `This model does not speak in any of the requested formats (${request.formats.join(", ")}).`);
        }
        const streamed = await googleStream(endpoint, request, send);
        if (streamed) return streamed;
        const result = await googleGenerateAudio(endpoint, request, send);
        async function* oneChunk(): AsyncIterable<Uint8Array> {
          yield result.pcm;
        }
        return { format: "pcm", sampleRate: result.sampleRate, audio: oneChunk() };
      }
      const gemini = isGeminiTts(request.model);
      // The private voice and OpenRouter return mono PCM at the rate in the response header.
      const rawPcm = endpoint.preset === "openrouter" || localVoice(request.model);
      const offered: readonly SpokenFormat[] = rawPcm ? ["pcm"] : ["opus", "pcm"];
      const format = request.formats.find((entry) => offered.includes(entry));
      if (!format) throw new ProviderFailure("refused", `This model does not speak in any of the requested formats (${request.formats.join(", ")}).`);
      let response: Response;
      try {
        response = await send(`${trimmed(endpoint.address)}/audio/speech`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(endpoint.key ? { authorization: `Bearer ${endpoint.key}` } : {}) },
          body: JSON.stringify({
            model: request.model, input: request.text, voice: request.voice ?? (gemini ? "Zephyr" : "alloy"), response_format: format,
            ...(request.language ? { language: request.language } : {}),
          }),
          signal: request.signal,
        });
      } catch (error) {
        throw failureOf(error, request.signal);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw httpFailure(response);
      }
      // Some OpenRouter voices return 44.1 kHz, outside the call service's supported rates.
      // Keep one converter per utterance so a split sample survives an HTTP chunk boundary.
      const pcm = format === "pcm" && rawPcm;
      const mime = response.headers.get("content-type") ?? "";
      if (pcm && /;\s*channels\s*=\s*(?!1\b)\d+/i.test(mime)) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderFailure("failed", "The provider did not return mono speech.");
      }
      const convert = pcm ? resampler(parsePcmRate(mime), OPENAI_PCM_RATE) : undefined;
      async function* chunks(): AsyncIterable<Uint8Array> {
        if (!response.body) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          const whole = convert ? convert(bytes) : bytes;
          if (whole.byteLength) yield whole;
          return;
        }
        const reader = response.body.getReader();
        const abort = () => { void reader.cancel().catch(() => undefined); };
        request.signal.addEventListener("abort", abort, { once: true });
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = convert ? convert(value) : value;
            if (bytes.byteLength) yield bytes;
          }
        } catch (error) {
          throw failureOf(error, request.signal);
        } finally {
          request.signal.removeEventListener("abort", abort);
          reader.releaseLock();
        }
      }
      return { format, ...(format === "pcm" ? { sampleRate: OPENAI_PCM_RATE } : {}), audio: chunks() };
    },
  };
  return engine;
}
