import { VOICE_BYTES_PER_SECOND, voiceMediaTypes, WAVEFORM_BARS, WAVEFORM_MAX } from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * A voice message's recording on its way in (V3; VOI-033, VOI-008): what the capability is handed is checked here
 * before a byte reaches the message provider. A WAV file says how long it is, and that is what is believed; any other
 * container is believed as far as its size allows, since nothing here decodes audio.
 */

export interface RecordingInput { audio: string; mediaType: string; seconds?: number; waveform?: number[]; language?: string }
export interface Recording { bytes: Uint8Array; mediaType: string; seconds: number; waveform: number[]; language?: string }

/** The room a container's own bytes may take beside the samples. */
const HEADER_BYTES = 64 * 1024;
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const extensions: Record<string, string> = { "audio/wav": "wav", "audio/ogg": "ogg", "audio/webm": "webm", "audio/mp4": "m4a", "audio/mpeg": "mp3" };

/** The media type without its parameters, as the list of containers names it: `audio/webm;codecs=opus` is `audio/webm`. */
export const containerOf = (mediaType: string) => {
  const type = mediaType.split(";")[0].trim().toLowerCase();
  return type === "audio/x-wav" || type === "audio/wave" ? "audio/wav" : type;
};
/** The name a recording is kept under in the provider's media store. */
export const recordingName = (mediaType: string) => `voice-message.${extensions[containerOf(mediaType)] ?? "bin"}`;
/** The most bytes a recording of this many seconds may be. */
export const recordingBytes = (seconds: number) => seconds * VOICE_BYTES_PER_SECOND + HEADER_BYTES;

/**
 * How long a WAV file plays, from its own header: the bytes of its samples over the bytes a second takes. Undefined
 * for what is not a WAV file of whole chunks.
 */
export function wavSeconds(bytes: Uint8Array): number | undefined {
  const ascii = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 44 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rate: number | undefined;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const id = ascii(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt " && size >= 16 && at + 24 <= bytes.byteLength) rate = view.getUint32(at + 16, true);
    // A recorder that streams may leave the size of the samples open; what is there is what plays.
    else if (id === "data") return rate ? Math.min(size, bytes.byteLength - at - 8) / rate : undefined;
    at += 8 + size + (size % 2);
  }
  return undefined;
}

/** A waveform as it is kept: at most `WAVEFORM_BARS` whole values from 0 to `WAVEFORM_MAX`, the loudest of each stretch. */
export function waveformOf(values: readonly number[]): number[] {
  const clean = values.map((value) => Number.isFinite(value) ? Math.max(0, Math.min(WAVEFORM_MAX, Math.round(value))) : 0);
  if (clean.length <= WAVEFORM_BARS) return clean;
  return Array.from({ length: WAVEFORM_BARS }, (_, bar) => {
    const from = Math.floor(bar * clean.length / WAVEFORM_BARS);
    return Math.max(...clean.slice(from, Math.max(from + 1, Math.floor((bar + 1) * clean.length / WAVEFORM_BARS))));
  });
}

/** What a voice message's recording is, or why it cannot be sent. `maxSeconds` is the organization's longest. */
export function readRecording(input: RecordingInput, maxSeconds: number): Recording {
  const mediaType = containerOf(String(input.mediaType ?? ""));
  if (!(voiceMediaTypes as readonly string[]).includes(mediaType)) {
    throw new WorkspaceError("invalid_input", `A voice message is recorded as one of ${voiceMediaTypes.join(", ")}.`);
  }
  if (typeof input.audio !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.audio)) throw new WorkspaceError("invalid_input", "`audio` is the recording in base64.");
  const bytes = new Uint8Array(Buffer.from(input.audio, "base64"));
  if (!bytes.byteLength) throw new WorkspaceError("invalid_input", "The recording is empty.");
  const limit = `A voice message is at most ${Math.floor(maxSeconds / 60) ? `${Math.floor(maxSeconds / 60)} minutes` : `${maxSeconds} seconds`} long here.`;
  if (bytes.byteLength > recordingBytes(maxSeconds)) throw new WorkspaceError("invalid_input", limit);
  const own = mediaType === "audio/wav" ? wavSeconds(bytes) : undefined;
  if (mediaType === "audio/wav" && !own) throw new WorkspaceError("invalid_input", "The recording is not a WAV file that can be played.");
  const seconds = own ?? input.seconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new WorkspaceError("invalid_input", "Say how many seconds the recording lasts.");
  // Half a second over is a recorder's last buffer, not a longer message.
  if (seconds > maxSeconds + 0.5) throw new WorkspaceError("invalid_input", limit);
  if (input.language !== undefined && !LANGUAGE.test(input.language)) throw new WorkspaceError("invalid_input", "`language` is a language tag such as en-US or zh-CN.");
  return {
    bytes, mediaType, seconds: Math.round(Math.min(seconds, maxSeconds) * 10) / 10, waveform: waveformOf(Array.isArray(input.waveform) ? input.waveform : []),
    ...(input.language ? { language: input.language } : {}),
  };
}
