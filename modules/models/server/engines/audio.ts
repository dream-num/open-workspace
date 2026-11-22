/*
 * The audio of voice input on its way to an engine (docs/design/voice-input.md, section 3). Clients send 16-bit
 * little-endian PCM, mono, at 16 kHz. An engine that wants another rate gets it resampled here, and one that wants
 * a file gets the samples wrapped as WAV. Nothing here keeps audio: what comes in goes out.
 */

/** The seconds a piece of 16-bit mono PCM lasts. */
export const secondsOf = (bytes: number, sampleRate: number) => bytes / 2 / sampleRate;

/** 16-bit mono PCM as a WAV file: the 44 bytes of its header, then the samples. */
export function wavOf(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const wav = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(wav.buffer);
  const ascii = (at: number, text: string) => { for (let index = 0; index < text.length; index++) wav[at + index] = text.charCodeAt(index); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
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
  view.setUint32(40, pcm.byteLength, true);
  wav.set(pcm, 44);
  return wav;
}

/**
 * The samples of a WAV file of 16-bit PCM, with its rate; several channels are mixed into one. `undefined` for
 * anything else: a compressed recording goes to the engine as the file it is.
 */
export function pcmOf(wav: Uint8Array): { pcm: Uint8Array; sampleRate: number } | undefined {
  if (wav.byteLength < 44 || String.fromCharCode(...wav.subarray(0, 4)) !== "RIFF" || String.fromCharCode(...wav.subarray(8, 12)) !== "WAVE") return undefined;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let format: { channels: number; sampleRate: number } | undefined;
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const id = String.fromCharCode(...wav.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    if (size > wav.byteLength - at - 8) return undefined;
    if (id === "fmt ") {
      if (size < 16) return undefined;
      if (view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 22, true) !== 16) return undefined;
      const channels = view.getUint16(at + 10, true), sampleRate = view.getUint32(at + 12, true);
      if (channels < 1 || channels > 32 || sampleRate < 8000 || sampleRate > 192000) return undefined;
      format = { channels, sampleRate };
    } else if (id === "data" && format) {
      const data = wav.subarray(at + 8, Math.min(wav.byteLength, at + 8 + size));
      if (data.byteLength % (2 * format.channels) !== 0) return undefined;
      if (format.channels === 1) return { pcm: data, sampleRate: format.sampleRate };
      const frames = Math.floor(data.byteLength / 2 / format.channels);
      const mixed = new Uint8Array(frames * 2);
      const from = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const to = new DataView(mixed.buffer);
      for (let frame = 0; frame < frames; frame++) {
        let sum = 0;
        for (let channel = 0; channel < format.channels; channel++) sum += from.getInt16((frame * format.channels + channel) * 2, true);
        to.setInt16(frame * 2, Math.round(sum / format.channels), true);
      }
      return { pcm: mixed, sampleRate: format.sampleRate };
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

/** PCM carried directly with a clock rate or in a 16-bit WAV container. */
export function recordingPcm(bytes: Uint8Array, mediaType: string) {
  const [type, ...parameters] = mediaType.toLowerCase().split(";").map(value => value.trim());
  if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave") return pcmOf(bytes);
  if (type !== "audio/l16" && type !== "audio/pcm") return undefined;
  const fields = parameters.map(parameter => parameter.split("=").map(value => value.trim()));
  if (fields.some(([name, value]) => name === "channels" && value !== "1")) return undefined;
  const rates = fields.filter(([name]) => name === "rate");
  if (rates.length > 1) return undefined;
  const rate = rates[0]?.[1];
  const sampleRate = rate === undefined ? 16_000 : Number(rate);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 || bytes.byteLength % 2) return undefined;
  return { pcm: bytes, sampleRate };
}

/**
 * Resamples 16-bit mono PCM as it streams, by linear interpolation, which is enough for speech going up in rate
 * (16 kHz to the 24 kHz of OpenAI's realtime sessions). It remembers where a piece ended, so that pieces join
 * without a step; a piece with half a sample keeps the odd byte for the next.
 */
export function resampler(from: number, to: number): (pcm: Uint8Array) => Uint8Array {
  if (![from, to].every(rate => Number.isInteger(rate) && rate >= 8000 && rate <= 192000)) throw new RangeError("Unsupported PCM sample rate.");
  if (from === to) return (pcm) => pcm;
  // The position of the next output sample, in input samples times `to`, counted from the sample before this piece:
  // whole numbers, so that a long recording does not drift.
  let position = to;
  let last = 0;
  let odd: number | undefined;
  return (piece) => {
    let pcm = piece;
    if (odd !== undefined) { pcm = new Uint8Array(piece.byteLength + 1); pcm[0] = odd; pcm.set(piece, 1); odd = undefined; }
    if (pcm.byteLength % 2) { odd = pcm[pcm.byteLength - 1]; pcm = pcm.subarray(0, pcm.byteLength - 1); }
    const count = pcm.byteLength / 2;
    if (!count) return new Uint8Array(0);
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    // Index 0 is the last sample of the piece before; 1 to `count` are this piece's.
    const sample = (index: number) => index === 0 ? last : view.getInt16((index - 1) * 2, true);
    const length = Math.max(0, 1 + Math.floor((count * to - position) / from));
    const bytes = new Uint8Array(length * 2);
    const written = new DataView(bytes.buffer);
    let offset = 0;
    while (position <= count * to) {
      const floor = Math.floor(position / to);
      const fraction = (position % to) / to;
      const left = sample(floor);
      written.setInt16(offset, fraction && floor < count ? Math.round(left + (sample(floor + 1) - left) * fraction) : left, true);
      offset += 2;
      position += from;
    }
    last = sample(count);
    position -= count * to;
    return bytes;
  };
}
