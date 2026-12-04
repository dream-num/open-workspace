import { createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import type { MediaSrtpParameters } from "@open-workspace/core/media-service";
import { rtpHeaderBytes, sequenceExtender } from "./rtp.ts";

/*
 * SRTP for the tracks that reach the service from another host (RFC 3711; AES-GCM by RFC 7714), with Node's own
 * crypto and nothing else: the key derivation, the two ciphers the media contract names, and the replay window. A
 * media service's exit sends with a key the workspace hands over in `track.start`; the service opens each packet
 * with it and drops what does not authenticate or was seen before.
 *
 * - The master key and salt come as one base64 text, the key first, as SDES and mediasoup write them.
 * - The session keys are derived once, at a key derivation rate of 0, as every WebRTC stack does.
 * - No master key identifier, and no encrypted header extensions (RFC 6904): an exit agrees on neither.
 * - `protect` is the same in the other direction: the voice's packets for an entry off this host (MA3), and what a
 *   test stands a sender on.
 */

interface Suite { key: number; salt: number; tag: number; aead: boolean }
const suites: Record<MediaSrtpParameters["cryptoSuite"], Suite> = {
  AES_CM_128_HMAC_SHA1_80: { key: 16, salt: 14, tag: 10, aead: false },
  AEAD_AES_128_GCM: { key: 16, salt: 12, tag: 16, aead: true },
  AEAD_AES_256_GCM: { key: 32, salt: 12, tag: 16, aead: true },
};
/** How many packets back a packet may come and still be taken once (RFC 3711, section 3.3.2). */
const REPLAY_WINDOW = 64;

export class SrtpKeyError extends Error {}

/** AES in counter mode from a 16-byte counter block: SRTP's key stream, and its key derivation function. */
function aesCtr(key: Uint8Array, counter: Uint8Array, data: Uint8Array): Buffer {
  const cipher = createCipheriv(key.byteLength === 32 ? "aes-256-ctr" : "aes-128-ctr", key, counter);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** One session key (RFC 3711, section 4.3.1): the label, shifted over the 48-bit index, into the master salt. */
function derive(masterKey: Uint8Array, masterSalt: Uint8Array, label: number, length: number): Buffer {
  // A 96-bit salt is used as 112 bits, zeros after it (RFC 7714, section 11).
  const block = Buffer.alloc(16);
  block.set(masterSalt, 0);
  block[7] ^= label;
  return aesCtr(masterKey, block, Buffer.alloc(length));
}

export interface SrtpContext {
  /** Opens one SRTP packet: the RTP packet, or `undefined` when it does not authenticate, repeats one, or is none. */
  unprotect(packet: Uint8Array): Uint8Array | undefined;
  /** Seals one RTP packet. */
  protect(packet: Uint8Array): Uint8Array;
}

export function srtpContext(parameters: MediaSrtpParameters): SrtpContext {
  const suite = suites[parameters.cryptoSuite];
  if (!suite) throw new SrtpKeyError("The SRTP crypto suite is not one this service has.");
  const master = Buffer.from(parameters.keyBase64, "base64");
  if (master.byteLength !== suite.key + suite.salt) throw new SrtpKeyError(`An ${parameters.cryptoSuite} key holds ${suite.key + suite.salt} bytes.`);
  const masterKey = master.subarray(0, suite.key), masterSalt = master.subarray(suite.key);
  const key = derive(masterKey, masterSalt, 0, suite.key);
  const auth = suite.aead ? undefined : derive(masterKey, masterSalt, 1, 20);
  const salt = derive(masterKey, masterSalt, 2, suite.salt);

  /** The 12 bytes both ciphers build their counter from: the source and the packet's index, into the session salt. */
  function nonce(ssrc: number, index: number): Buffer {
    const bytes = Buffer.alloc(suite.salt);
    const at = suite.salt - 10;
    bytes.writeUInt32BE(ssrc, at);
    bytes.writeUInt32BE(Math.floor(index / 65536), at + 4);
    bytes.writeUInt16BE(index % 65536, at + 8);
    for (let i = 0; i < suite.salt; i++) bytes[i] ^= salt[i];
    return bytes;
  }
  const counter = (ssrc: number, index: number) => Buffer.concat([nonce(ssrc, index), Buffer.alloc(2)]);
  const tagOf = (data: Uint8Array, roc: number) => {
    const rollover = Buffer.alloc(4);
    rollover.writeUInt32BE(roc);
    return createHmac("sha1", auth!).update(data).update(rollover).digest().subarray(0, suite.tag);
  };

  // One window per source: an exit sends one, and a second would otherwise replay into the first's numbers.
  const sources = new Map<number, { extender: ReturnType<typeof sequenceExtender>; highest: number; seen: Set<number> }>();
  const sent = new Map<number, ReturnType<typeof sequenceExtender>>();

  return {
    unprotect(packet) {
      const header = rtpHeaderBytes(packet);
      if (header === undefined || packet.byteLength < header + suite.tag) return undefined;
      const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      const sequence = view.getUint16(2), ssrc = view.getUint32(8);
      // A source is remembered only once one of its packets authenticated: forged packets under new source numbers
      // take no place, so they cannot crowd out the sender that holds the key.
      const known = sources.get(ssrc);
      const source = known ?? { extender: sequenceExtender(), highest: -1, seen: new Set<number>() };
      const index = source.extender.of(sequence);
      if (index < 0 || index <= source.highest - REPLAY_WINDOW || source.seen.has(index)) return undefined;
      const body = packet.subarray(header, packet.byteLength - suite.tag), tag = packet.subarray(packet.byteLength - suite.tag);
      let plain: Buffer;
      if (suite.aead) {
        const decipher = createDecipheriv(suite.key === 32 ? "aes-256-gcm" : "aes-128-gcm", key, nonce(ssrc, index), { authTagLength: suite.tag });
        decipher.setAAD(packet.subarray(0, header));
        decipher.setAuthTag(tag);
        try { plain = Buffer.concat([decipher.update(body), decipher.final()]); } catch { return undefined; }
      } else {
        const expected = tagOf(packet.subarray(0, packet.byteLength - suite.tag), Math.floor(index / 65536));
        if (!timingSafeEqual(expected, tag)) return undefined;
        plain = aesCtr(key, counter(ssrc, index), body);
      }
      // Only a packet that authenticated moves the window: a forged number cannot shut the real sender out.
      if (!known) {
        // Authenticated, so it holds the key; still, a sender that changes its source number endlessly is bounded.
        if (sources.size >= 4) return undefined;
        sources.set(ssrc, source);
      }
      source.extender.seen(index);
      source.seen.add(index);
      if (index > source.highest) {
        source.highest = index;
        for (const old of source.seen) if (old <= index - REPLAY_WINDOW) source.seen.delete(old);
      }
      const opened = new Uint8Array(header + plain.byteLength);
      opened.set(packet.subarray(0, header));
      opened.set(plain, header);
      return opened;
    },
    protect(packet) {
      const header = rtpHeaderBytes(packet);
      if (header === undefined) throw new RangeError("Only an RTP packet is sealed.");
      const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      const ssrc = view.getUint32(8);
      let extender = sent.get(ssrc);
      if (!extender) sent.set(ssrc, extender = sequenceExtender());
      const index = extender.of(view.getUint16(2));
      extender.seen(index);
      const head = packet.subarray(0, header), body = packet.subarray(header);
      if (suite.aead) {
        const cipher = createCipheriv(suite.key === 32 ? "aes-256-gcm" : "aes-128-gcm", key, nonce(ssrc, index), { authTagLength: suite.tag });
        cipher.setAAD(head);
        return Buffer.concat([head, cipher.update(body), cipher.final(), cipher.getAuthTag()]);
      }
      const sealed = Buffer.concat([head, aesCtr(key, counter(ssrc, index), body)]);
      return Buffer.concat([sealed, tagOf(sealed, Math.floor(index / 65536))]);
    },
  };
}
