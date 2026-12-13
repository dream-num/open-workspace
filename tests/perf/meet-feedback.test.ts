import assert from "node:assert/strict";
import { test } from "node:test";
import { feedbackClock } from "./meet-feedback.ts";

test("feedback cadence excludes ICE, RTP, NACK, receiver reports and truncated packets", () => {
  const clock = feedbackClock();
  const packet = (first: number, second: number) => Buffer.from([first, second, ...Buffer.alloc(18)]);
  for (const item of [packet(0, 1), packet(0x81, 205), packet(0x80, 201), packet(0x8f, 205).subarray(0, 10)]) {
    clock.receive(item, 1);
    clock.send(item, 1);
  }
  clock.send(packet(0x90, 230), 2);
  clock.receive(packet(0x90, 230), 2);
  assert.deepEqual(clock.sample(10), { reports: 0, packets: 1, gapP95Ms: null, maxGapMs: null, maxMediaGapMs: null, sinceFeedbackMs: null });
  clock.send(packet(0x80, 102), 60);
  clock.receive(packet(0x8f, 205), 70);
  assert.deepEqual(clock.sample(75), { reports: 1, packets: 1, gapP95Ms: null, maxGapMs: null, maxMediaGapMs: 58, sinceFeedbackMs: 5 });
});

test("a silent window preserves the next transport feedback gap and does not report stale intervals", () => {
  const clock = feedbackClock();
  const feedback = Buffer.from([0x8f, 205, ...Buffer.alloc(18)]);
  clock.receive(feedback, 0);
  clock.sample(10);
  assert.equal(clock.sample(200).sinceFeedbackMs, 200);
  for (let i = 0; i < 20; i++) clock.receive(feedback, 250 + i * 50);
  assert.deepEqual(clock.sample(1210), { reports: 20, packets: 0, gapP95Ms: 50, maxGapMs: 250, maxMediaGapMs: null, sinceFeedbackMs: 10 });
  assert.equal(clock.sample(1240).gapP95Ms, null);
});
