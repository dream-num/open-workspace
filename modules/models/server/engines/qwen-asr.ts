import type { TranscriptResult } from "@open-workspace/server-core/models";
import { httpFailure, ProviderFailure } from "../providers/failures.ts";
import type { Endpoint } from "../providers/index.ts";
import type { SpeechRequest } from "./index.ts";

// Bailian accepts a complete utterance as input_audio, including the original Opus
// from the call voice service. Preserve the connection's route and cancellation.
export async function transcribeQwen(endpoint: Endpoint, request: SpeechRequest, audio: Uint8Array, language?: string): Promise<TranscriptResult> {
  const bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  const type = { RIFF: "wav", OggS: "ogg", fLaC: "flac" }[bytes.toString("ascii", 0, 4)];
  if (!type) throw new ProviderFailure("refused", "Qwen recognition needs WAV, Ogg or FLAC audio.");
  const data = `data:audio/${type};base64,${bytes.toString("base64")}`;
  const response = await (endpoint.transport?.send ?? fetch)(`${endpoint.address.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST", signal: request.signal,
    headers: { "Content-Type": "application/json", ...(endpoint.key && { Authorization: `Bearer ${endpoint.key}` }) },
    body: JSON.stringify({
      model: request.model,
      messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data } }] }],
      ...(language && { asr_options: { language } }),
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw httpFailure(response);
  }
  const body = await response.json() as { choices?: { message?: { content?: unknown; annotations?: { language?: string }[] } }[] };
  const message = body?.choices?.[0]?.message;
  if (typeof message?.content !== "string") throw new ProviderFailure("invalid_output", "Qwen returned no transcript.");
  const detected = message.annotations?.[0]?.language;
  return { text: message.content.trim(), ...(typeof detected === "string" && { language: detected }) };
}
