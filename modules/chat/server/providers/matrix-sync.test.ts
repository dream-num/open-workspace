import assert from "node:assert/strict";
import { test } from "node:test";
import { roomTimeline, type HistoryPage } from "./matrix-timeline.ts";

test("a limited incremental Matrix sync recovers offline events in room order across pages", async () => {
  const events = Array.from({ length: 425 }, (_, index) => ({
    event_id: String(index), type: index === 26 ? "edit" : "message", at: index === 26 ? 0 : index,
  }));
  // Simulate an overlap at the tail, an empty intermediate page, and clocks out of timeline order.
  const pages = new Map<string, HistoryPage<typeof events[number]>>([
    ["gap", { chunk: events.slice(26, 226).reverse(), end: "mid" }],
    ["mid", { chunk: [], end: "old" }],
    ["old", { chunk: events.slice(0, 26).reverse(), end: "last-sync" }],
  ]);
  const calls: string[] = [];
  const result = await roomTimeline("last-sync", { limited: true, prev_batch: "gap", events: events.slice(225) }, async (from, to) => {
    assert.equal(to, "last-sync");
    calls.push(from);
    return pages.get(from)!;
  });
  assert.deepEqual(calls, ["gap", "mid", "old"]);
  assert.deepEqual(result, events);
});

test("a broken or failed Matrix history page prevents a successful sync", async () => {
  await assert.rejects(roomTimeline("old", { limited: true }, async () => ({ chunk: [] })), /no history token/);
  await assert.rejects(roomTimeline("old", { limited: true, prev_batch: "mid" }, async () => ({ chunk: [], end: "mid" })), /did not advance/);
  await assert.rejects(roomTimeline("old", { limited: true, prev_batch: "mid" }, async () => { throw new Error("offline"); }), /offline/);
});

test("Matrix initial and uninterrupted syncs use the supplied timeline directly", async () => {
  const events = [{ event_id: "new" }];
  const noHistory = async () => { throw new Error("History should not be requested"); };
  assert.deepEqual(await roomTimeline(undefined, { limited: true, events }, noHistory), events);
  assert.deepEqual(await roomTimeline("old", { events }, noHistory), events);
  assert.deepEqual(await roomTimeline("old", { limited: true, prev_batch: "mid", events }, async () => ({ chunk: [] })), events);
});
