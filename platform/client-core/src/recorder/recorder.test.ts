import assert from "node:assert/strict";
import { test } from "node:test";
import { canRecord, recordingTypeOf, startRecording } from "./index.ts";

test("MP4 with H.264 is recorded where a browser can, since everything plays it", () => {
  assert.deepEqual(recordingTypeOf(() => true), { mimeType: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", extension: "mp4" });
});

test("a browser that records MP4 only with its own codecs still records MP4, which carries its length", () => {
  const linuxChrome = new Set(["video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]);
  assert.deepEqual(recordingTypeOf((type) => linuxChrome.has(type)), { mimeType: "video/mp4", extension: "mp4" });
});

test("a browser that records only WebM records WebM, and one that records nothing has no type", () => {
  assert.deepEqual(recordingTypeOf((type) => type.startsWith("video/webm")), { mimeType: "video/webm;codecs=vp9,opus", extension: "webm" });
  assert.equal(recordingTypeOf(() => false), undefined);
});

test("where nothing can be recorded, the streams handed over are still stopped", async () => {
  assert.equal(canRecord(), false);
  let stopped = 0;
  const stream = { getTracks: () => [{ stop: () => { stopped++; } }], getVideoTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
  const recording = startRecording(stream, [stream], { maxSeconds: 10, videoBitsPerSecond: 1 });
  assert.equal(await recording.done, undefined);
  assert.equal(stopped, 2);
});
