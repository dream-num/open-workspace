import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_AVAILABILITY_IDS } from "@open-workspace/core/api";
import { createAvailabilityCache } from "./availability-cache.ts";

const ready = (id: string) => ({ id, availability: { state: "ready" as const } });

test("CAP-06: checks share one bounded batch and refresh only when requested", async () => {
  let time = 0;
  const reads: string[][] = [];
  const cache = createAvailabilityCache(async ids => {
    reads.push(ids);
    return ids.filter(id => id !== "notes.note.hidden").map(ready);
  }, () => time);
  const id = "notes.note.list";
  const hidden = "notes.note.hidden";
  const first = cache.read(id);
  const other = cache.read(hidden);
  await Promise.resolve();
  assert.equal(cache.read(id), first);
  assert.deepEqual(await first, { state: "ready" });
  assert.equal(await other, undefined);
  time += 19_999;
  await Promise.all([cache.read(id), cache.read(hidden)]);
  time++;
  assert.deepEqual(reads, [[id, hidden]]);
  await cache.read(id);
  await cache.read(id, true);
  assert.deepEqual(reads, [[id, hidden], [id], [id]]);
  await Promise.all(Array.from({ length: MAX_AVAILABILITY_IDS + 1 }, (_, i) => cache.read("notes.note.item" + i)));
  assert.deepEqual(reads.slice(3).map(group => group.length), [MAX_AVAILABILITY_IDS, 1]);
});

test("CAP-06: clearing the session discards a late reply without disturbing the new caller", async () => {
  const id = "notes.note.list";
  let reads = 0;
  const cache = createAvailabilityCache(async () => ++reads === 1 ? [ready(id)] : []);
  const old = cache.read(id);
  await Promise.resolve();
  cache.clear();
  const current = cache.read(id);
  assert.equal(await old, undefined);
  assert.equal(await current, undefined);
  assert.equal(await cache.read(id), undefined);
  assert.equal(reads, 2);
});

test("CAP-06: a network error and a temporary provider failure can both be retried", async () => {
  let reads = 0;
  const id = "notes.note.list";
  const cache = createAvailabilityCache(async () => {
    reads++;
    if (reads === 1) throw Error("Offline");
    if (reads === 2) return [{ id, availability: { state: "unavailable" } }];
    return [ready(id)];
  });
  await assert.rejects(cache.read(id), /Offline/);
  assert.deepEqual(await cache.read(id), { state: "unavailable" });
  assert.deepEqual(await cache.read(id), { state: "ready" });
  assert.equal(reads, 3);
});

test("CAP-06: reopening a disabled action sees newly configured features without waiting for expiry", async () => {
  for (const state of ["not_configured", "not_enabled", "unsupported"] as const) {
    let reads = 0;
    const id = "notes.note.list";
    const cache = createAvailabilityCache(async () => ++reads === 1 ? [{ id, availability: { state } }] : [ready(id)]);
    assert.deepEqual(await cache.read(id), { state });
    assert.deepEqual(await cache.read(id), { state: "ready" });
    assert.deepEqual(await cache.read(id), { state: "ready" });
    assert.equal(reads, 2);
  }
});
