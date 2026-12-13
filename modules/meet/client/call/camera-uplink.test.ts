import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { cameraBudget, cameraUplink, economyRecovery, watchCameraUplink } from "./camera-uplink.ts";

function samples() {
  let time = 0, packets = 0, frames = 0, delay = 0;
  return (queueMs = 1, idle = false) => {
    time++;
    if (!idle) {
      packets += 100;
      frames += 30;
      delay += queueMs / 10;
    }
    return {
      captured: time * 30,
      thumbnail: { id: "low", timestamp: time * 1000, packetsSent: time * 5, totalPacketSendDelay: time * 0.005 },
      main: { id: "hd", timestamp: time * 1000, packetsSent: packets, totalPacketSendDelay: delay,
        framesEncoded: frames, qualityLimitationReason: idle ? "bandwidth" : "none" },
    };
  };
}

test("a transient send queue is ignored and sustained pressure releases only HD until departures stabilize", () => {
  const next = samples(), decide = cameraUplink(3);
  for (const ms of [0, 150, 5, 150]) assert.equal(decide(next(ms), false), undefined);
  assert.equal(decide(next(150), false), 0);
  assert.equal(decide(next(1, true), true), undefined);
  assert.equal(decide(undefined, true), undefined);
  for (let i = 0; i < 3; i++) assert.equal(decide(next(1, true), true), undefined);
  assert.equal(decide(next(1, true), true), 1);
});

test("a stuck high layer gets one staggered probe until five healthy samples permit another", () => {
  const next = samples(), decide = cameraUplink(2);
  decide(next(), false);
  for (let i = 0; i < 4; i++) assert.equal(decide(next(0, true), false), undefined);
  assert.equal(decide(next(0, true), false), 0);
  assert.equal(decide(next(0, true), true), 1);
  for (let i = 0; i < 12; i++) assert.equal(decide(next(0, true), false), undefined);
  for (let i = 0; i < 5; i++) decide(next(), false);
  for (let i = 0; i < 4; i++) assert.equal(decide(next(0, true), false), undefined);
  assert.equal(decide(next(0, true), false), 0);
});

test("missing capture, counter resets and a replaced source never authorize a layer change", () => {
  const next = samples(), decide = cameraUplink(2);
  for (let i = 0; i < 8; i++) {
    const row = next(150);
    assert.equal(decide({ ...row, captured: undefined }, false), undefined);
    assert.equal(decide(next(150), false), undefined);
    const stale = next(150);
    assert.equal(decide({ ...stale, main: { ...stale.main, packetsSent: 0 } }, false), undefined);
    assert.equal(decide(next(150), false), undefined);
    const replaced = next(150);
    assert.equal(decide({ ...replaced, main: { ...replaced.main, id: "other" } }, false), undefined);
  }
});

test("the watcher matches negotiated RIDs, never resumes a paused producer and stops with its owner", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const actions: number[] = [];
  const next = samples();
  let close: (() => void) | undefined, requests = 0;
  const camera = {
    rtpParameters: { encodings: [{ rid: "low" }, { rid: "high" }] },
    observer: { once(_event: string, callback: () => void) { close = callback; } },
    paused: false, closed: false, track: { muted: false },
    async setMaxSpatialLayer(layer: number) { actions.push(layer); },
    async getStats() {
      requests++;
      const sample = next(requests <= 3 ? 150 : 1);
      const base = { type: "outbound-rtp", kind: "video", mediaSourceId: "capture" };
      const reports = [{ ...base, ...sample.main, rid: "high" }, { ...base, ...sample.thumbnail, rid: "low" }];
      return { values: () => reports, get: () => ({ frames: sample.captured }) };
    },
  };
  watchCameraUplink(camera as unknown as Parameters<typeof watchCameraUplink>[0], () => 0);
  async function advance(count: number) {
    for (let i = 0; i < count; i++) {
      t.mock.timers.tick(1000);
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  await advance(3);
  assert.deepEqual(actions, [0]);
  camera.paused = true;
  await advance(6);
  assert.equal(requests, 3);
  assert.deepEqual(actions, [0]);
  camera.paused = false;
  await advance(6);
  assert.deepEqual(actions, [0, 1]);
  close!();
  await advance(3);
  assert.equal(requests, 9);
});

test("a dormant encoding waits for a clear path and gets one more probe only after bandwidth returns", () => {
  const next = samples(), decide = cameraUplink(3);
  const read = (available: number, roundTripMs = 2, limited = false) =>
    decide({ ...next(1, true), available, roundTripMs }, limited);
  for (let i = 0; i < 9; i++) assert.equal(read(400_000, 150), undefined);
  for (let i = 0; i < 4; i++) assert.equal(read(400_000), undefined);
  assert.equal(read(400_000), 0);
  assert.equal(read(400_000, 200, true), undefined);
  assert.equal(read(400_000, 2, true), 1);
  for (let i = 0; i < 19; i++) assert.equal(read(610_000), undefined);
  assert.equal(read(599_999), undefined);
  assert.equal(read(600_000), 0);
  assert.equal(read(610_000, 2, true), 1);
  for (let i = 0; i < 40; i++) assert.equal(read(2_000_000), undefined);
});

test("a disabled high RID may disappear while the thumbnail still proves the queue has drained", () => {
  const next = samples(), decide = cameraUplink(2);
  decide(next(), false);
  decide(next(110), false);
  assert.equal(decide(next(110), false), 0);
  const low = () => ({ ...next(1, true), main: undefined });
  assert.equal(decide(low(), true), undefined);
  assert.equal(decide(low(), true), 1);
  for (let i = 0; i < 10; i++) assert.equal(decide(low(), false), undefined);
});

test("a native Chrome sender holds only the negotiated main RID without renegotiating or losing its cap", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const next = samples(), changes: boolean[] = [];
  let active = true;
  const camera = {
    rtpParameters: { encodings: [{ rid: "low" }, { rid: "high" }] },
    observer: { once() {} },
    rtpSender: {
      getParameters: () => ({ encodings: [{ rid: "high", active, maxBitrate: 1_500_000 }, { rid: "low", active: true }] }),
      async setParameters({ encodings }: RTCRtpSendParameters) {
        assert.deepEqual(encodings[1], { rid: "low", active: true });
        assert.equal(encodings[0].maxBitrate, 1_500_000);
        active = encodings[0].active !== false;
        changes.push(active);
      },
    },
    async getStats() {
      const sample = next(1, true);
      const base = { type: "outbound-rtp", kind: "video", mediaSourceId: "capture" };
      const reports = [{ ...base, ...sample.thumbnail, rid: "low" }];
      return { values: () => active ? [...reports, { ...base, ...sample.main, rid: "high" }] : reports,
        get: () => ({ frames: sample.captured }) };
    },
  };
  const controller = watchCameraUplink(camera as unknown as Parameters<typeof watchCameraUplink>[0], () => 0);
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(controller?.limited, i === 5);
  }
  assert.deepEqual(changes, [false, true]);
  assert.equal(controller?.holds, 1);
});

test("camera budgets use headroom and consecutive samples before changing quality", () => {
  const decide = cameraBudget();
  assert.equal(decide(0, 800_000), 0);
  assert.equal(decide(0, undefined), 0);
  assert.equal(decide(0, 800_000), 0);
  assert.equal(decide(0, 800_000), 1);
  for (let i = 0; i < 8; i++) assert.equal(decide(1, i % 2 ? 1_510_000 : 1_490_000), 1);
  assert.equal(decide(1, 2_000_000, "cpu"), 1);
  assert.equal(decide(1, 2_000_000, "cpu"), 2);
  assert.equal(decide(2, 900_000), 2);
  assert.equal(decide(2, 900_000), 1);
  assert.equal(decide(1, 1_900_000), 1);
  assert.equal(decide(1, 1_900_000), 0);
});

test("fresh feedback delay blocks upgrades and a transient bandwidth dip preserves resolution", () => {
  const decide = cameraBudget();
  assert.equal(decide(0, 2_000_000, "none", 150), 0);
  assert.equal(decide(0, 2_000_000, "none", 120), 1);
  assert.equal(decide(1, 520_000), 1);
  assert.equal(decide(1, 520_000), 1);
  assert.equal(decide(1, 2_000_000, "none", 10), 1);
  assert.equal(decide(1, 2_000_000, "none", 130), 1);
  assert.equal(decide(1, 2_000_000, "none", 10), 1);
  assert.equal(decide(1, 2_000_000, "none", 10), 0);
});

test("an unsuccessful trial can retry without reaching the uncapped rate and doubles its cooldown", () => {
  const next = samples(), recover = economyRecovery(3);
  const trials: number[] = [];
  for (let i = 1; i <= 100; i++) {
    if (recover(2, { ...next(), available: 490_000, roundTripMs: 3 })) trials.push(i);
  }
  assert.deepEqual(trials, [4, 36, 98]);
});

test("an economy trial needs consecutive prompt departures and cannot loop at low bandwidth", () => {
  const next = samples(), recover = economyRecovery(3);
  const tick = (level = 2, available = 520_000, roundTripMs = 10, delay = 1) =>
    recover(level, { ...next(delay), available, roundTripMs });
  for (let i = 0; i < 10; i++) assert.equal(tick(2, 400_000), false);
  for (const interrupted of [() => tick(2, 520_000, 100), () => tick(2, 520_000, 10, 80),
    () => recover(2), () => recover(2, { ...next(1, true), available: 520_000, roundTripMs: 1 })]) {
    assert.equal(tick(), false);
    assert.equal(tick(), false);
    assert.equal(interrupted(), false);
  }
  assert.equal(tick(), false);
  assert.equal(tick(), false);
  assert.equal(tick(), true);
  for (let i = 0; i < 30; i++) assert.equal(tick(), false);
  for (let i = 0; i < 5; i++) assert.equal(tick(1, 1_000_000), false);
  assert.equal(tick(), false);
  assert.equal(tick(), false);
  assert.equal(tick(), true);
});

test("the native sender restores the original caps and leaves the second encoding and microphone alone", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const next = samples();
  let available = 340_000;
  const original = { rid: "high", active: true, maxBitrate: 1_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 };
  const thumbnail = { rid: "low", active: true, maxFramerate: 5 };
  const writes: RTCRtpEncodingParameters[][] = [];
  const camera = {
    rtpParameters: { encodings: [thumbnail, original] },
    observer: { once() {} },
    rtpSender: {
      getParameters: () => ({ encodings: structuredClone(writes.at(-1) ?? [original, thumbnail]) }),
      async setParameters({ encodings }: RTCRtpSendParameters) { writes.push(encodings); },
    },
    async getStats() {
      const sample = next();
      const base = { type: "outbound-rtp", kind: "video", mediaSourceId: "capture", transportId: "transport" };
      const rows = [{ ...base, ...sample.thumbnail, rid: "low" }, { ...base, ...sample.main, rid: "high" }];
      return { values: () => rows, get: (key: string) => key === "transport" ? { selectedCandidatePairId: "pair" }
        : key === "pair" ? { availableOutgoingBitrate: available, currentRoundTripTime: 0.001 } : { frames: sample.captured } };
    },
  };
  const controller = watchCameraUplink(camera as unknown as Parameters<typeof watchCameraUplink>[0], () => 0);
  for (let i = 0; i < 8; i++) {
    if (i === 4) available = 2_000_000;
    t.mock.timers.tick(1000);
    await nextTurn();
  }
  assert.deepEqual(writes.map(([row]) => [row.maxFramerate, row.maxBitrate, row.scaleResolutionDownBy]), [
    [22, 780_000, 1], [15, 350_000, 2], [22, 780_000, 1], [30, 1_500_000, 1],
  ]);
  for (const [, low] of writes) assert.deepEqual(low, thumbnail);
  assert.deepEqual(writes.at(-1)?.[0], original);
  // A brief estimate dip during an economy trial must not immediately force another resize.
  available = 520_000;
  for (let i = 1; i <= 40; i++) {
    t.mock.timers.tick(1000);
    await nextTurn();
    if (i === 6 || i === 17 || i >= 22) assert.equal(controller?.level, 2);
    if (i >= 18 && i <= 21) assert.equal(controller?.level, 1);
  }
  assert.equal(controller?.trials, 1);
  assert.equal(controller?.holds, 0);
  assert.equal(writes.length, 8);
  for (const [, low] of writes.slice(4)) assert.deepEqual(low, thumbnail);
});
