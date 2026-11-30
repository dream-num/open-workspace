import { createOpenAI } from "@ai-sdk/openai";
import { experimental_generateSpeech as generateSpeech } from "ai";
import { failureOf, ProviderFailure, type Endpoint } from "../providers/index.ts";

/*
 * The engines that read text aloud (V5; docs/design/voice-input.md, sections 4 and 7): speech synthesis, the other
 * way round from index.ts. One kind of service so far, OpenAI's `/audio/speech`, which many providers and a
 * company's own servers speak too. A connection's key goes to its own address and nowhere else, and never to a
 * page; the text reaches a provider only through here. No engine keeps the text or the audio.
 */

export interface SynthesisRequest {
  model: string;
  /** Plain text, already cut to what is read at once. */
  text: string;
  /** A voice selected by the caller or organization, by its name at the provider. */
  voice?: string;
  signal: AbortSignal;
}

export interface SynthesisEngine {
  /** The text as speech: a whole file in memory, with its media type. */
  speak(request: SynthesisRequest): Promise<{ bytes: Uint8Array; mediaType: string }>;
}

const trimmed = (address: string) => address.replace(/\/+$/, "");

export function synthesisEngineFor(endpoint: Endpoint): SynthesisEngine {
  const speaks = endpoint.family === "openai" || endpoint.family === "openai-compatible";
  return {
    async speak(request) {
      if (!speaks) throw new ProviderFailure("refused", "This kind of connection offers no speech synthesis the workspace can call: use an OpenAI or OpenAI-compatible one.");
      try {
        // OpenRouter's Gemini speech models offer PCM and WAV. WAV carries the header a browser needs.
        const gemini = endpoint.preset === "openrouter" && /^google\/gemini-.*-tts(?:[-:]|$)/.test(request.model);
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
  };
}
