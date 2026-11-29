import assert from "node:assert/strict";
import { test } from "node:test";
import { videoDelta } from "./meet-video-sample.ts";

test("camera timing uses the browser clock and counts only comparable native RTP reports", () => {
  const zero = { series: 1, sampledAt: 30, frames: 0, packets: 0, bytes: 0 };
  const received = { series: 1, sampledAt: 5033, frames: 90, packets: 120, bytes: 75000 };
  assert.deepEqual(videoDelta(zero, received), {
    openingReported: true, closingReported: true, continuous: true, sampleMs: 5003, frames: 90, packets: 120, bytes: 75000,
  });
  const late = videoDelta({ ...zero, series: null }, received);
  assert.deepEqual(late, { openingReported: false, closingReported: true, continuous: false, sampleMs: 5003,
    frames: null, packets: null, bytes: null });
  for (const field of ["frames", "packets", "bytes"] as const) {
    const incomplete = { ...zero, [field]: undefined };
    assert.equal(videoDelta(incomplete, received).openingReported, false);
    assert.equal(videoDelta(incomplete, received).frames, null);
    assert.equal(videoDelta(zero, { ...received, [field]: undefined }).closingReported, false);
  }
  for (const end of [{ ...received, series: null }, { ...received, series: 2 }, { ...received, frames: 1 }]) {
    const delta = videoDelta({ ...zero, frames: 5 }, end);
    assert.equal(delta.continuous, false);
    assert.equal(delta.frames, null);
  }
});
