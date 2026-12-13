import assert from "node:assert/strict";
import { test } from "node:test";
import { primaryLayer, watchPrimary } from "./camera-layers.ts";

function reports(low: number, high: number, ssrc = 2) {
  return [{ rid: "high", ssrc, packetCount: high }, { rid: "low", ssrc: 1, packetCount: low }];
}

test("early fallback requires continuing thumbnails and stable HD recovery before promotion", () => {
  const choose = primaryLayer("low", "high");
  assert.equal(choose(reports(1, 20)), 1);
  assert.equal(choose(reports(2, 20)), 1);
  assert.equal(choose(reports(2, 20)), 1);
  assert.equal(choose(reports(3, 20)), 1);
  assert.equal(choose(reports(4, 20)), 0);
  assert.equal(choose(reports(5, 21)), 0);
  assert.equal(choose(reports(6, 21)), 0);
  assert.equal(choose(reports(7, 22)), 0);
  assert.equal(choose(reports(8, 23)), 0);
  assert.equal(choose(reports(9, 24)), 1);
});

test("two sustained high-rate windows restore HD early but a single burst cannot", () => {
  const choose = primaryLayer("low", "high");
  choose(reports(1, 20));
  choose(reports(2, 20));
  assert.equal(choose(reports(3, 20)), 0);
  assert.equal(choose(reports(4, 60)), 0);
  assert.equal(choose(reports(5, 60)), 0);
  assert.equal(choose(reports(6, 64)), 0);
  assert.equal(choose(reports(7, 68)), 1);
});

test("a new high SSRC must establish its own cadence before early promotion", () => {
  const choose = primaryLayer("low", "high");
  choose(reports(1, 20));
  choose(reports(2, 20));
  assert.equal(choose(reports(3, 20)), 0);
  assert.equal(choose(reports(4, 25)), 0);
  assert.equal(choose(reports(5, 30, 3)), 0);
  assert.equal(choose(reports(6, 35, 3)), 0);
  assert.equal(choose(reports(7, 40, 3)), 1);
});

test("missing counters, replaced streams and packet resets cannot prove a stall or pin a thumbnail", () => {
  const choose = primaryLayer("low", "high");
  for (const row of [reports(1, 20), reports(2, 20), reports(3, 20, 3), reports(4, 20, 3), reports(5, 1, 3), reports(6, 1, 3)]) {
    assert.equal(choose(row), 1);
  }
  assert.equal(choose(reports(7, 1, 3)), 0);
  assert.equal(choose([]), 0);
  assert.equal(choose([]), 0);
  assert.equal(choose([]), 1);
});

test("primary receivers share one camera sample and the last close stops sampling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const watch = watchPrimary({ async getStats() { return reports(++reads, 10); } } as unknown as Parameters<typeof watchPrimary>[0], "low", "high");
  function receiver() {
    let close: () => void;
    const layers: number[] = [];
    watch({
      observer: { once(_event: string, callback: () => void) { close = callback; } },
      preferredLayers: { spatialLayer: 1 },
      async setPreferredLayers({ spatialLayer }: { spatialLayer: number }) { layers.push(spatialLayer); },
    } as unknown as Parameters<typeof watch>[0]);
    return { layers, close: () => close() };
  }
  const first = receiver(), second = receiver();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(200);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(reads, 3);
  assert.deepEqual(first.layers, [0]);
  assert.deepEqual(second.layers, [0]);
  first.close();
  second.close();
  t.mock.timers.tick(1000);
  assert.equal(reads, 3);
});
