import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MAX_OGG_BUFFER_BYTES, MAX_OGG_PACKET_BYTES, oggOpusPackets } from "./voice.ts";

function oggPage(segments: Uint8Array[]): Uint8Array {
  const headerLen = 27 + segments.length;
  const bodyLen = segments.reduce((sum, s) => sum + s.byteLength, 0);
  const out = new Uint8Array(headerLen + bodyLen);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[26] = segments.length;
  let offset = headerLen;
  for (let i = 0; i < segments.length; i++) {
    out[27 + i] = segments[i].byteLength;
    out.set(segments[i], offset);
    offset += segments[i].byteLength;
  }
  return out;
}

test("oggOpusPackets extracts valid Opus payloads and skips OpusHead/OpusTags", async () => {
  const head = oggPage([new TextEncoder().encode("OpusHead\x01\x01")]);
  const tags = oggPage([new TextEncoder().encode("OpusTags\x00\x00")]);
  const payload = new Uint8Array([0xf8, 0xff, 0xfe]);
  const audio = oggPage([payload]);

  async function* chunks() {
    yield head;
    yield tags;
    yield audio;
  }
  const got: Uint8Array[] = [];
  for await (const pkt of oggOpusPackets(chunks())) got.push(pkt);
  assert.equal(got.length, 1);
  assert.deepEqual([...got[0]], [...payload]);
});

test("oggOpusPackets fails closed when buffered Ogg bytes exceed MAX_OGG_BUFFER_BYTES", async () => {
  // Incomplete Ogg page declaring 255 segments of 255 bytes (65,025 bytes) repeated beyond buffer limit.
  const incompleteHeader = new Uint8Array(27 + 255);
  incompleteHeader.set([0x4f, 0x67, 0x67, 0x53], 0);
  incompleteHeader[26] = 255;
  incompleteHeader.fill(255, 27);

  async function* chunks() {
    yield incompleteHeader;
    // Feed chunks that keep buf growing past MAX_OGG_BUFFER_BYTES before page completes.
    yield new Uint8Array(MAX_OGG_BUFFER_BYTES);
  }
  await assert.rejects(async () => {
    for await (const _pkt of oggOpusPackets(chunks())) { /* drain */ }
  }, (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /page buffer limit/.test(err.message));
});

test("oggOpusPackets fails closed when an unterminated Ogg packet exceeds MAX_OGG_PACKET_BYTES", async () => {
  // Valid Ogg pages where every segment has length 255 (never terminating a packet).
  const fullSegment = new Uint8Array(255).fill(0xaa);
  const fullPage = oggPage(Array.from({ length: 200 }, () => fullSegment)); // 51,000 bytes per page

  async function* chunks() {
    const pagesNeeded = Math.ceil((MAX_OGG_PACKET_BYTES + 1) / (200 * 255)) + 1;
    for (let i = 0; i < pagesNeeded; i++) yield fullPage;
  }
  await assert.rejects(async () => {
    for await (const _pkt of oggOpusPackets(chunks())) { /* drain */ }
  }, (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input" && /maximum packet size/.test(err.message));
});
