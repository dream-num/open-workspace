import assert from "node:assert/strict";
import { test } from "node:test";
import { pcmOf, resampler, secondsOf, wavOf } from "./audio.ts";

const pcm = (samples: number[]) => new Uint8Array(new Int16Array(samples).buffer);
const samples = (bytes: Uint8Array) => [...new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2)];

test("PCM is wrapped as a WAV file an engine reads, and read back from one", () => {
  const audio = pcm([0, 1000, -1000, 32767]);
  const wav = wavOf(audio, 16_000);
  assert.equal(wav.byteLength, 44 + 8);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  assert.deepEqual(pcmOf(wav), { pcm: audio, sampleRate: 16_000 });
  assert.equal(pcmOf(new Uint8Array(100)), undefined);
  assert.equal(secondsOf(32_000, 16_000), 1);
});

test("audio is resampled as it streams, the same whatever the pieces it comes in", () => {
  const ramp = Array.from({ length: 320 }, (_value, index) => index * 10);
  const whole = samples(resampler(16_000, 24_000)(pcm(ramp)));
  // Three samples out for every two in, from the first sample on, and a ramp stays a ramp.
  assert.equal(whole.length, 479);
  assert.deepEqual(whole.slice(0, 4), [0, 7, 13, 20]);
  const pieces = resampler(16_000, 24_000);
  const bytes = pcm(ramp);
  // Cut at an odd byte, in the middle of a sample.
  const joined = [...samples(Uint8Array.from([...pieces(bytes.subarray(0, 101)), ...pieces(bytes.subarray(101, 400)), ...pieces(bytes.subarray(400))]))];
  assert.deepEqual(joined, whole);
  assert.deepEqual(resampler(16_000, 16_000)(bytes), bytes);
});
