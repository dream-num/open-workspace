import assert from "node:assert/strict";
import { test } from "node:test";
import { pcmOf, recordingPcm, resampler, secondsOf, wavOf } from "./audio.ts";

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

test("a recording with an invalid rate, channel count, incomplete sample or overlong chunk is refused", () => {
  const pcm = new Uint8Array(400);
  for (const rate of [0, -1, NaN, 192001]) {
    assert.equal(recordingPcm(pcm, `audio/L16;rate=${rate}`), undefined);
    assert.throws(() => resampler(rate, 16000), RangeError);
  }
  assert.equal(recordingPcm(pcm.subarray(1), "audio/pcm"), undefined);
  for (const [offset, value] of [[22, 0], [24, 2], [40, 1000]]) {
    const wav = wavOf(pcm, 16000);
    const header = new DataView(wav.buffer);
    if (offset === 22) header.setUint16(offset, value, true); else header.setUint32(offset, value, true);
    assert.equal(recordingPcm(wav, "audio/wav"), undefined);
  }
});

test("raw PCM declares one channel while stereo WAV is downmixed using its own channel count", () => {
  const values = pcm([100, 300, -100, -300]);
  assert.equal(recordingPcm(values, "audio/L16;rate=16000;channels=2"), undefined);
  assert.equal(recordingPcm(values, "audio/L16; channels = 0"), undefined);
  assert.deepEqual(recordingPcm(values, "audio/L16;rate=16000;channels=1")?.pcm, values);
  const stereo = wavOf(values, 16000);
  new DataView(stereo.buffer).setUint16(22, 2, true);
  assert.deepEqual(samples(recordingPcm(stereo, "audio/wav")!.pcm), [200, -200]);
});
