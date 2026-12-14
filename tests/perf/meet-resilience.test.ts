import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { assessSeat, drillClocks, observeSeat, seatBudget, summarizeSeat } from "./meet-resilience.ts";

test("a delayed presentation cannot extend an outage or hide a missed slide", async () => {
  let time = 0, pages = 0;
  const slide = Promise.withResolvers<void>(), timer = Promise.withResolvers<void>();
  const fault: Parameters<ReturnType<typeof drillClocks>["restore"]>[0] = { receiver: 3, priorHeight: 720, priorHolds: 0, started: 0 };
  const clocks = drillClocks({
    navigate: async () => { pages++; await slide.promise; },
    change: async (person, on) => { assert.equal(person, 4); assert.equal(on, true); },
  }, () => time, ms => { assert.equal(ms, 3500); return timer.promise; });
  clocks.restore(fault);
  clocks.navigate();
  time = 3500;
  timer.resolve();
  await tick();
  assert.equal(fault.released, 3500);
  time = 30_000;
  clocks.navigate();
  assert.equal(pages, 1);
  assert.ok(clocks.failures.has("document"));
  time = 37_550;
  slide.resolve();
  await clocks.finish();
  assert.deepEqual(clocks.slides, [{ at: 0, ms: 37_550, ok: true }]);
});

function seat() {
  const row = seatBudget();
  row.heights = Array(1800).fill(720);
  row.rates = Array(1800).fill(20);
  row.toneWindows = 1800;
  return row;
}

test("excellent requires both HD and 20 fps per seat and limits deliberate gallery holds", () => {
  const row = seat();
  row.heights.fill(360, 0, 89);
  row.slow = 89;
  row.holds = 89;
  assert.deepEqual(assessSeat(summarizeSeat(row)), []);
  row.rates[89] = 15;
  row.slow++;
  row.holds++;
  assert.deepEqual(assessSeat(summarizeSeat(row)), ["quality", "gallery"]);
  row.heights[89] = 360;
  assert.equal(summarizeSeat(row).p05Height, 360);
});

test("a stable median never compensates for missing evidence, lost audio, screen or incomplete recovery", () => {
  const initial = summarizeSeat(seat());
  assert.deepEqual(assessSeat({ ...initial, missing: 1 }), ["missing_counters"]);
  assert.deepEqual(assessSeat({ ...initial, audioStalls: 1 }), ["audio"]);
  assert.deepEqual(assessSeat({ ...initial, screenFreezes: 1 }), ["screen"]);
  assert.deepEqual(assessSeat({ ...initial, stillHeld: true }), ["gallery"]);
  assert.deepEqual(assessSeat({ ...initial, freezes: 6, freezeMs: 1000 }), []);
  assert.deepEqual(assessSeat({ ...initial, freezes: 7 }), ["primary"]);
  assert.deepEqual(assessSeat({ ...initial, freezeMs: 1001 }), ["primary"]);
});

function snapshot(time: number) {
  const camera = { series: 1, sampledAt: time * 1000, frames: 25 * time, received: 25 * time, packets: time * 30,
    bytes: time * 2000, height: 720, playing: true, freezes: 0, freezeSeconds: 0, presented: time * 25 };
  const tiles = Array.from({ length: 11 }, (_, i) => ({
    id: String(i), kind: i < 8 ? "video" : "audio", series: "stream" + i,
    paused: false, packets: 20 * time, decoded: 5 * time, freezes: 0,
  }));
  return { person: 1, paused: 0, nextPaused: 0, packets: 50 * time, samples: 48000 * time, audioSeries: "audio",
    twoTones: true, camera, screen: { ...camera }, tiles };
}

test("a planned thumbnail hold does not exempt a stalled screen, audio or unheld tile", () => {
  const budget = seatBudget(), prior = snapshot(1), current = snapshot(2);
  current.tiles[0].paused = true;
  current.tiles[0].decoded = current.tiles[1].decoded = current.tiles[8].decoded = 5;
  current.paused = current.nextPaused = 1;
  current.screen.presented = prior.screen.presented;
  type Row = Parameters<typeof observeSeat>[1];
  observeSeat(budget, prior as unknown as Row, current as unknown as Row, 2000);
  assert.equal(budget.audioStalls, 1);
  assert.equal(budget.thumbnailStalls, 1);
  assert.equal(budget.screenStalls, 1);
  assert.equal(budget.holds, 1);
  assert.equal(budget.interruptions, 0);
});
