import { createOpenAI } from "@ai-sdk/openai";
import { experimental_generateSpeech as generateSpeech } from "ai";
import type { SpokenFormat } from "@open-workspace/server-core/models";
import { failureOf, ProviderFailure, retryAfterOf, type Endpoint } from "../providers/index.ts";

/*
 * The engines that read text aloud (V5, MA3; docs/design/voice-input.md, sections 4 and 7; docs/design/agent-host.md,
 * section 3): speech synthesis, the other way round from index.ts. One kind of service so far, OpenAI's
 * `/audio/speech`, which many providers and a company's own servers speak too. A connection's key goes to its own
 * address and nowhere else, and never to a page; the text reaches a provider only through here. No engine keeps the
 * text or the audio.
 *
 * `speak` answers one whole file in memory (V5). `speakStream` asks `/audio/speech` for `opus` or `pcm` directly
 * over `fetch` and yields the bytes as they arrive, so a call's agent starts speaking without waiting for the whole
 * utterance (MA3; AGH-120, AGH-300).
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
  if (status === 401 || status === 403) return new ProviderFailure("refused", `The provider refused the key (${status}).`, { status });
  if (status >= 400 && status < 500) return new ProviderFailure("refused", `The provider did not accept the request (${status}).`, { status });
  return new ProviderFailure("failed", `The provider failed (${status}).`, { status, temporary: status >= 500 });
}

export function synthesisEngineFor(endpoint: Endpoint, send: typeof fetch = fetch): SynthesisEngine {
  const speaks = endpoint.family === "openai" || endpoint.family === "openai-compatible";
  const isGeminiTts = (model: string) => endpoint.preset === "openrouter" && /^google\/gemini-.*-tts(?:[-:]|$)/.test(model);
  return {
    async speak(request) {
      if (!speaks) throw new ProviderFailure("refused", "This kind of connection offers no speech synthesis the workspace can call: use an OpenAI or OpenAI-compatible one.");
      try {
        // OpenRouter's Gemini speech models offer PCM and WAV. WAV carries the header a browser needs.
        const gemini = isGeminiTts(request.model);
        const answer = await generateSpeech({
          model: createOpenAI({ baseURL: trimmed(endpoint.address), apiKey: endpoint.key ?? "" }).speech(request.model),
          text: request.text, voice: request.voice ?? (gemini ? "Zephyr" : "alloy"), outputFormat: gemini ? "wav" : "mp3",
          maxRetries: 0, abortSignal: request.signal,
        });
        return { bytes: answer.audio.uint8Array, mediaType: answer.audio.mediaType || (gemini ? "audio/wav" : "audio/mpeg") };
      } catch (error) {
        throw failureOf(error, request.signal);
      }
    },

    async speakStream(request) {
      if (!speaks) throw new ProviderFailure("refused", "This kind of connection offers no speech synthesis the workspace can call: use an OpenAI or OpenAI-compatible one.");
      const gemini = isGeminiTts(request.model);
      const offered: readonly SpokenFormat[] = gemini ? ["pcm"] : ["opus", "pcm"];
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
      async function* chunks(): AsyncIterable<Uint8Array> {
        if (!response.body) {
          const whole = new Uint8Array(await response.arrayBuffer());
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
            if (value && value.byteLength) yield value;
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
}
