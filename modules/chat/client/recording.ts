import { WAVEFORM_BARS, WAVEFORM_MAX } from "@open-workspace/chat-contracts";

/*
 * A voice message's recording as the page makes it (V3; VOI-033): what the shared capture hears, 16-bit PCM at 16 kHz
 * mono, wrapped as a WAV file. Every browser plays that and every speech model reads it, so a recording made in one
 * browser is played in any other and transcribed without a converter; it costs 32 KB a second, 19 MB for the ten
 * minutes a voice message may last (modules/chat/DESIGN.md, "Open").
 */

export const RECORDING_TYPE = "audio/wav";

/** The frames of a capture as one WAV file: the 44 bytes of its header, then the samples. */
export function wavOf(frames: readonly ArrayBuffer[], sampleRate: number): Uint8Array {
  const size = frames.reduce((sum, frame) => sum + frame.byteLength, 0);
  const wav = new Uint8Array(44 + size);
  const view = new DataView(wav.buffer);
  const ascii = (at: number, text: string) => { for (let index = 0; index < text.length; index++) wav[at + index] = text.charCodeAt(index); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + size, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, size, true);
  let at = 44;
  for (const frame of frames) { wav.set(new Uint8Array(frame), at); at += frame.byteLength; }
  return wav;
}

/**
 * The bars a player draws, from the loudness of each frame (its root mean square, 0 to 1): at most `WAVEFORM_BARS`
 * values from 0 to `WAVEFORM_MAX`, the loudest of each stretch. The square root lifts quiet speech, which would
 * otherwise draw as a flat line beside one loud word.
 */
export function barsOf(levels: readonly number[], bars = WAVEFORM_BARS): number[] {
  const scaled = levels.map((level) => Math.min(WAVEFORM_MAX, Math.round(Math.sqrt(Math.max(0, level)) * WAVEFORM_MAX)));
  if (scaled.length <= bars) return scaled;
  return Array.from({ length: bars }, (_, bar) => {
    const from = Math.floor(bar * scaled.length / bars);
    return Math.max(...scaled.slice(from, Math.max(from + 1, Math.floor((bar + 1) * scaled.length / bars))));
  });
}

/** Seconds as a recorder and a player show them: 0:07, 1:30. */
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
