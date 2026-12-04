import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { mediaSrtpSuites } from "@open-workspace/core/media-service";
import { readRtp, writeRtp } from "./rtp.ts";
import { SrtpKeyError, srtpContext } from "./srtp.ts";

/*
 * SRTP against another implementation's packets: libsrtp 2.6.0's own reference packets (test/srtp_driver.c,
 * `srtp_validate` and `srtp_validate_gcm`), which mediasoup's worker is built on. A key that derives or a counter
 * that is built differently gives other bytes.
 */

const hex = (text: string) => Buffer.from(text.replace(/\s+/g, ""), "hex");
const plain = hex("800f1234 decafbad cafebabe" + " abababab".repeat(4));
const reference = [
  { cryptoSuite: "AES_CM_128_HMAC_SHA1_80" as const, key: hex("e1f97a0d3e018be0d64fa32c06de4139 0ec675ad498afeebb6960b3aabe6"),
    sealed: hex("800f1234 decafbad cafebabe 4e55dc4c e79978d8 8ca4d215 949d2402 b78d6acc 99ea179b 8dbb") },
  { cryptoSuite: "AEAD_AES_128_GCM" as const, key: hex("000102030405060708090a0b0c0d0e0f a0a1a2a3a4a5a6a7a8a9aaab"),
    sealed: hex("800f1234 decafbad cafebabe c5002ede 04cfdd2e b91159e0 880aa06e d2976826 f796b201 df3131a1 27e8a392") },
];

for (const { cryptoSuite, key, sealed } of reference) {
  test(`${cryptoSuite} seals and opens libsrtp's reference packet, and takes it once`, () => {
    const parameters = { cryptoSuite, keyBase64: key.toString("base64") };
    assert.deepEqual(Buffer.from(srtpContext(parameters).protect(plain)), sealed);
    const receiver = srtpContext(parameters);
    assert.deepEqual(Buffer.from(receiver.unprotect(sealed)!), plain);
    assert.equal(receiver.unprotect(sealed), undefined, "a packet that was taken is not taken again");
    const forged = Buffer.from(sealed);
    forged[14] ^= 1;
    assert.equal(srtpContext(parameters).unprotect(forged), undefined, "a changed packet does not authenticate");
    const header = Buffer.from(sealed);
    header[1] ^= 1;
    assert.equal(srtpContext(parameters).unprotect(header), undefined, "nor does one whose header was changed");
  });
}

for (const cryptoSuite of mediaSrtpSuites) {
  test(`${cryptoSuite} carries a stream past the sequence number's wrap, out of order, and refuses another key`, () => {
    const keyBase64 = randomBytes(cryptoSuite === "AES_CM_128_HMAC_SHA1_80" ? 30 : cryptoSuite === "AEAD_AES_128_GCM" ? 28 : 44).toString("base64");
    const sender = srtpContext({ cryptoSuite, keyBase64 }), receiver = srtpContext({ cryptoSuite, keyBase64 });
    const packets = Array.from({ length: 40 }, (_, index) => writeRtp({
      payloadType: 111, sequence: 65520 + index, timestamp: index * 960, ssrc: 0x1234abcd, extensions: new Map([[1, new Uint8Array([index])]]), payload: randomBytes(3 + index),
    }));
    const sealed = packets.map((packet) => sender.protect(packet));
    // Each pair arrives the wrong way round, the wrap among them.
    const order = packets.map((_, index) => index % 2 ? index - 1 : index + 1);
    for (const index of order) assert.deepEqual(Buffer.from(receiver.unprotect(sealed[index])!), Buffer.from(packets[index]), `packet ${index}`);
    assert.equal(readRtp(receiver.unprotect(sender.protect(writeRtp({ payloadType: 111, sequence: 24, timestamp: 0, ssrc: 0x1234abcd, payload: new Uint8Array(1) })))!)!.sequence, 24);
    for (const packet of sealed) assert.equal(receiver.unprotect(packet), undefined, "nothing is taken twice");
    const other = srtpContext({ cryptoSuite, keyBase64: randomBytes(Buffer.from(keyBase64, "base64").byteLength).toString("base64") });
    assert.equal(other.unprotect(sealed[0]), undefined);
    assert.equal(receiver.unprotect(new Uint8Array(8)), undefined);
  });
}

test("a key of the wrong length is refused before anything is opened with it", () => {
  assert.throws(() => srtpContext({ cryptoSuite: "AEAD_AES_256_GCM", keyBase64: randomBytes(30).toString("base64") }), SrtpKeyError);
  assert.throws(() => srtpContext({ cryptoSuite: "none" as never, keyBase64: "" }), SrtpKeyError);
});

test("packets under new source numbers that do not authenticate take no place: the sender with the key is still heard after many forgeries", () => {
  const keyBase64 = randomBytes(30).toString("base64");
  const parameters = { cryptoSuite: "AES_CM_128_HMAC_SHA1_80" as const, keyBase64 };
  const sender = srtpContext(parameters), receiver = srtpContext(parameters), forger = srtpContext({ ...parameters, keyBase64: randomBytes(30).toString("base64") });
  for (let ssrc = 1; ssrc <= 64; ssrc++) {
    assert.equal(receiver.unprotect(forger.protect(writeRtp({ payloadType: 111, sequence: 1, timestamp: 0, ssrc, payload: randomBytes(3) }))), undefined);
  }
  const real = writeRtp({ payloadType: 111, sequence: 7, timestamp: 0, ssrc: 0xabcdef, payload: randomBytes(3) });
  assert.deepEqual(Buffer.from(receiver.unprotect(sender.protect(real))!), Buffer.from(real), "the real sender is heard");
});
