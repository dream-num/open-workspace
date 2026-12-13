import assert from "node:assert/strict";
import { test } from "node:test";
import { addFreezes, feedbackInterval, galleryFailure, interruptedPair, publisherWindow, receiverInterval, receiverWindow, senderInterval, slowStage, videoDelta } from "./meet-video-sample.ts";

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

test("a stage stall records which counters progressed and keeps a reset distinct from zero frames", () => {
  const previous = { packets: 3, camera: { series: 1, packets: 10, bytes: 1500, frames: 5, sampledAt: 10 } };
  const current = { packets: 21, camera: { series: 1, packets: 30, bytes: 4600, frames: 15, sampledAt: 1010 } };
  assert.equal(interruptedPair(previous, current), undefined);
  assert.equal(interruptedPair(previous, { ...current, packets: 3 })?.audioPackets, 0);
  assert.deepEqual(interruptedPair(previous, { ...current, camera: { ...current.camera, frames: 5 } }),
    { audioPackets: 18, videoPackets: 20, decodedFrames: 0, continuous: true, elapsedMs: 1000 });
  assert.equal(interruptedPair(previous, { ...current, camera: { ...current.camera, series: 2 } })?.decodedFrames, null);
});

test("a stale 720p label cannot hide a bandwidth pause or turn missing statistics into evidence", () => {
  const start = { id: "high", sampledAt: 100, height: 720, frames: 8, sent: 25, captured: 10 };
  const idle = { ...start, sampledAt: 1100, captured: 40, reason: "bandwidth" };
  assert.deepEqual(senderInterval(start, idle), { fps: 0, pausedByBandwidth: true });
  for (const change of [{ limited: true }, { sent: 26 }, { captured: 10 }, { reason: "cpu" }, { sent: undefined }, { captured: undefined }]) {
    assert.equal(senderInterval(start, { ...idle, ...change }).pausedByBandwidth, false);
  }
  for (const change of [{ id: "low" }, { frames: 1 }, { sampledAt: 100 }, { id: undefined }]) {
    assert.deepEqual(senderInterval(start, { ...idle, ...change }), { fps: null, pausedByBandwidth: false });
  }
  assert.deepEqual(senderInterval(start, { ...idle, frames: 38, sent: 120 }), { fps: 30, pausedByBandwidth: false });
});

test("a thumbnail freeze survives further progress and unknown counters cannot pass", () => {
  assert.equal(addFreezes(2, true, 9, 10), 3);
  assert.equal(addFreezes(2, true, 9, 9), 2);
  assert.equal(addFreezes(null, true, 9, 9), null);
  assert.equal(addFreezes(0, false, 9, 10), null);
  assert.equal(addFreezes(0, true, 9, 0), null);
  assert.equal(addFreezes(0, true, undefined, 10), null);
});

test("the 30 minute gate stops only once a failed seat cannot recover its P05 or a stall is observed", () => {
  const clean = { interruptions: 0, thumbnailStalls: 0, freezes: 0, thumbnailFreezes: 0, limited: 0, slowByReceiver: [0, 89, 0] };
  assert.equal(galleryFailure(1800, clean), undefined);
  assert.equal(galleryFailure(1800, { ...clean, limited: 1 }), "camera_backoff");
  assert.equal(galleryFailure(1800, { ...clean, slowByReceiver: [0, 90, 0] }), "receiver_below_target");
  assert.equal(galleryFailure(1800, { ...clean, thumbnailFreezes: 1 }), "thumbnail_freeze");
  assert.equal(galleryFailure(1800, { ...clean, thumbnailFreezes: null }), "missing_freeze_counter");
  assert.equal(galleryFailure(1800, { ...clean, freezes: null }), "missing_freeze_counter");
  assert.equal(galleryFailure(1800, { ...clean, freezes: 1 }), "browser_freeze");
  assert.equal(galleryFailure(1800, { ...clean, interruptions: 1 }), "primary_interruption");
  assert.equal(galleryFailure(1800, { ...clean, thumbnailStalls: 1 }), "thumbnail_interruption");
});

test("feedback averages only new RTCP measurements on matching RIDs, including a live thumbnail", () => {
  const first = [{ id: "main", count: 5, totalSeconds: 2 }, { id: "low", count: 1, totalSeconds: 1 }];
  assert.equal(feedbackInterval(first, first), undefined);
  assert.equal(feedbackInterval(first, [{ id: "replacement", count: 9, totalSeconds: 4 }]), undefined);
  assert.equal(feedbackInterval(first, [{ id: "main", count: 6, totalSeconds: 1 }]), undefined);
  assert.equal(feedbackInterval(first, [{ id: "main", count: 2, totalSeconds: 3 }]), undefined);
  assert.equal(feedbackInterval(first, [{ id: "main", count: 6 }]), undefined);
  assert.equal(feedbackInterval(first, [first[0], { id: "low", count: 3, totalSeconds: 1.25 }]), 125);
  assert.equal(feedbackInterval(first, [{ id: "low", count: 3, totalSeconds: 1.25 }, { id: "main", count: 6, totalSeconds: 2.5 }]), 250);
});

test("a missing feedback interval cannot masquerade as a zero RTT while the camera keeps capturing", () => {
  const first = { id: "main", frames: 2, sent: 10, sampledAt: 100, captured: 3, height: 720, feedback: [] };
  const last = { ...first, captured: 33, sampledAt: 1100, reason: "bandwidth", roundTripMs: 0 };
  assert.deepEqual(publisherWindow([first], [last]), {
    captureReports: 1, captureP05Fps: 30, rtcpSenders: 0, rtcpP95Ms: null, iceP95Ms: 0,
    uplinkMedianKbps: null, encodingHd: 0, pausedByBandwidth: 1,
  });
  assert.equal(publisherWindow([first], [{ ...last, id: "new" }]).captureP05Fps, null);
});

test("receiver diagnostics distinguish RTP, assembly, decode and playout without manufacturing missing samples", () => {
  const start = { series: 2, sampledAt: 100, frames: 4, packets: 20, bytes: 3000, received: 5, presented: 3,
    decodeSeconds: 0.02, emitted: 5, bufferSeconds: 0.6, dropped: 1 };
  const late = { ...start, sampledAt: 1100 };
  const rtp = { ...late, packets: 40, bytes: 6000 };
  const assembled = { ...rtp, received: 15 };
  const decoded = { ...assembled, frames: 14, emitted: 15, decodeSeconds: 0.07, bufferSeconds: 1.1, dropped: 2 };
  assert.deepEqual(receiverWindow([start, start, start, start], [late, rtp, assembled, decoded]), {
    comparable: 4, assembledReports: 4, presentedReports: 4, noPackets: 1, noAssembly: 1, noDecode: 1, noPresentation: 1,
    decodeP95Ms: 5, bufferP95Ms: 50, dropped: 1, nacks: null, plis: null, retransmitted: null,
  });
  const first = { ...start, nacks: 3, plis: 1, retransmitted: 2 };
  const last = { ...rtp, nacks: 4, plis: 1, retransmitted: 5 };
  assert.equal(receiverWindow([first], [last]).retransmitted, 3);
  assert.equal(receiverWindow([first], [last]).nacks, 1);
  assert.equal(receiverWindow([first], [last]).plis, 0);
  assert.equal(receiverWindow([first, start], [last, last]).nacks, null);
  assert.equal(receiverInterval(start, { ...rtp, received: undefined })?.noAssembly, false);
  assert.equal(receiverInterval(start, { ...decoded, presented: 0 })?.noPresentation, false);
  assert.equal(receiverInterval(start, { ...decoded, series: 3 }), undefined);
  assert.equal(receiverInterval(start, { ...decoded, decodeSeconds: 0 })?.decodeMs, undefined);
  assert.equal(receiverInterval(start, late)?.bufferMs, undefined);
  assert.equal(receiverWindow([start], [{ ...decoded, dropped: 0 }]).dropped, null);
});

test("a slow receiver is only attributed to decode when enough complete frames arrived on HD", () => {
  const first = { series: 1, sampledAt: 100, frames: 3, packets: 9, bytes: 1500, received: 5 };
  const last = { series: 1, sampledAt: 1100, frames: 18, packets: 99, bytes: 6000, received: 30, height: 720 };
  assert.equal(slowStage(24, 720, 0, first, last), "sender");
  assert.equal(slowStage(30, 720, 0, first, last), "thumbnail");
  assert.equal(slowStage(30, 720, 1, first, { ...last, height: 90 }), "unknown");
  assert.equal(slowStage(30, 720, 1, first, { ...last, received: 29 }), "arrival");
  assert.equal(slowStage(30, 720, 1, first, last), "decode");
  assert.equal(slowStage(30, 720, 1, first, { ...last, series: 2 }), "unknown");
  assert.equal(slowStage(null, 720, 1, first, last), "unknown");
});
