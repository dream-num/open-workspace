import { createRequire } from "node:module";
import { VOICE_PCM } from "@open-workspace/core/call-voice-service";

/*
 * What the service needs of a codec (docs/design/agent-host.md, section 3): Opus packets to 16-bit PCM at 16 kHz
 * mono, for the speech models that take nothing else. opusCodec answers it with libopus through `@discordjs/opus`,
 * the service's one native dependency; a service without it passes Opus through and says so in `node.describe`, and
 * the tests of everything but decoding run that way. Encoding the voice's PCM joins this interface with the voice
 * (MA3).
 */

export interface VoiceDecoder {
  /** One Opus packet as 16-bit little-endian PCM at `VOICE_PCM.hearRate`, mono. Throws on bytes that are no packet. */
  decode(packet: Uint8Array): Uint8Array;
}
export interface VoiceEncoder {
  /** One frame of 16-bit little-endian mono PCM (20 ms at its rate) as one Opus packet. */
  encode(pcm: Uint8Array): Uint8Array;
}
export interface VoiceCodec {
  readonly name: string;
  readonly version: string;
  /** A decoder of one track: Opus is decoded with the state of the packets before, so tracks never share one. */
  decoder(): VoiceDecoder;
  /** An encoder for the agent's voice at one of `VOICE_PCM.sayRates`. Absent for a codec that only decodes. */
  encoder?(sampleRate: number): VoiceEncoder;
}

/** libopus, or `undefined` where the addon was not built for this platform: the service then passes Opus through. */
export function opusCodec(log?: (line: string) => void): VoiceCodec | undefined {
  const require = createRequire(import.meta.url);
  try {
    const { OpusEncoder } = require("@discordjs/opus") as { OpusEncoder: new (rate: number, channels: number) => { decode(packet: Buffer): Buffer; encode(pcm: Buffer): Buffer } };
    const { version } = require("@discordjs/opus/package.json") as { version: string };
    // The addon's one class holds a decoder too. Made once here, so that a broken build is known at start.
    new OpusEncoder(VOICE_PCM.hearRate, VOICE_PCM.channels);
    return {
      name: "libopus (@discordjs/opus)", version,
      decoder() {
        const opus = new OpusEncoder(VOICE_PCM.hearRate, VOICE_PCM.channels);
        return { decode: (packet) => opus.decode(Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength)) };
      },
      encoder(sampleRate: number) {
        const opus = new OpusEncoder(sampleRate, VOICE_PCM.channels);
        return { encode: (pcm) => opus.encode(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)) };
      },
    };
  } catch (error) {
    log?.(`The Opus codec is not available, so tracks are passed through as Opus only: ${(error as Error)?.message ?? error}`);
    return undefined;
  }
}
