import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveWindow } from "./live-window.ts";

function word(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}
function box(type: string, ...payload: Buffer[]) {
  const body = Buffer.concat(payload);
  return Buffer.concat([word(body.length + 8), Buffer.from(type), body]);
}
function init() {
  const media = box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from("vide")), box("mdhd", Buffer.alloc(12), word(90000)));
  return Buffer.concat([box("ftyp"), box("moov", box("trak", box("tkhd", Buffer.alloc(12), word(1)), media))]);
}
function fragment(time: number) {
  const track = box("traf", box("tfhd", word(0), word(1)), box("tfdt", word(0), word(time)));
  return Buffer.concat([box("moof", track), box("mdat", word(1))]);
}

test("a live program uses decode time, rolls off old fragments and forgets all bytes at revocation", () => {
  const live = createLiveWindow();
  live.append(init());
  live.append(fragment(0));
  assert.equal(live.read("index.m3u8"), undefined);
  live.append(Buffer.concat([fragment(45000), fragment(135000)]));
  assert.match(live.read("index.m3u8")!.toString(), /#EXTINF:0.500000,\n0.m4s\n#EXTINF:1.000000,/);
  for (let i = 2; i <= 14; i++) live.append(fragment(i * 90000));
  assert.equal(live.read("2.m4s"), undefined);
  assert.deepEqual(live.read("3.m4s"), fragment(180000));
  assert.match(live.read("index.m3u8")!.toString(), /#EXT-X-MEDIA-SEQUENCE:3\n/);
  live.close();
  for (const path of ["3.m4s", "init.mp4", "index.m3u8"]) assert.equal(live.read(path), undefined);
  assert.throws(() => live.append(init()));
});

test("malformed or discontinuous encoders cannot keep a stale program on air", () => {
  for (const bytes of [fragment(0), fragment(700000), Buffer.alloc(4), box("moof"), box("free")]) {
    const live = createLiveWindow();
    live.append(Buffer.concat([init(), fragment(0), fragment(90000)]));
    assert.throws(() => live.append(bytes));
    assert.equal(live.read("index.m3u8"), undefined);
  }
});
