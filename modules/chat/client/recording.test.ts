import assert from "node:assert/strict";
import { test } from "node:test";
import { barsOf, clock, wavOf } from "./recording.ts";

test("a capture's frames become one WAV file that says how long it is, and its loudness the bars of a player", () => {
  const frames = [new Int16Array([1, -2, 3]).buffer, new Int16Array([4, 5]).buffer];
  const wav = wavOf(frames, 16_000);
  const view = new DataView(wav.buffer);
  const ascii = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  assert.deepEqual([ascii(0), ascii(8), ascii(12), ascii(36)], ["RIFF", "WAVE", "fmt ", "data"]);
  // 16-bit PCM, one channel, 16 kHz, 32 000 bytes a second; ten bytes of samples after the header.
  assert.deepEqual([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true), view.getUint16(34, true)], [1, 1, 16_000, 32_000, 16]);
  assert.deepEqual([wav.byteLength, view.getUint32(4, true), view.getUint32(40, true)], [54, 46, 10]);
  assert.deepEqual([...new Int16Array(wav.buffer.slice(44))], [1, -2, 3, 4, 5]);

  assert.deepEqual(barsOf([0, 0.25, 1, 4, -1]), [0, 512, 1024, 1024, 0]);
  const many = barsOf(Array.from({ length: 6400 }, (_, index) => index % 100 === 0 ? 1 : 0.01));
  assert.deepEqual([many.length, Math.min(...many), Math.max(...many)], [64, 1024, 1024]);
  assert.deepEqual(barsOf([]), []);
  assert.deepEqual([clock(0), clock(7.9), clock(90), clock(600)], ["0:00", "0:07", "1:30", "10:00"]);
});
