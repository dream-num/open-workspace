import assert from "node:assert/strict";
import { test } from "node:test";
import { createRosterRefresh, participantCount, stageTiles } from "./roster.ts";

test("the count distinguishes a bounded stage from a complete roster", () => {
  assert.equal(participantCount(1, true), "1");
  assert.equal(participantCount(16, true), "16");
  assert.equal(participantCount(17, true), "16+");
  assert.equal(participantCount(22, true), "16+");
  assert.equal(participantCount(2000, false), "2000");
});

test("a large stage keeps the local tile, late cameras, agents and hands without drawing the audience", () => {
  const people = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), ...(i === 90 && { hand: 1 }), ...(i === 91 && { kind: "agent" as const }) }));
  const tiles = stageTiles(people, "1999", ["1500", "1700"]);
  assert.equal(tiles.length, 16);
  for (const id of ["1999", "1500", "1700", "90", "91"]) assert.ok(tiles.some(tile => tile.id === id));
  const small = people.slice(0, 10);
  assert.equal(stageTiles(small, "3", []), small);
});

test("a burst of admissions during a roster read needs only one follow-up and polls cannot queue", async () => {
  let reads = 0;
  const roster = createRosterRefresh(async () => { reads++; return 2000; });
  const done = roster.refresh();
  for (let person = 0; person < 2000; person++) {
    roster.poll(false);
    void roster.refresh();
  }
  assert.equal(reads, 1);
  await done;
  assert.equal(reads, 2);
  const next = roster.refresh();
  roster.poll(false);
  await next;
  assert.equal(reads, 3);
});

test("live large rooms fetch the roster on changes and recover on disconnect or a failed read", async () => {
  let reads = 0;
  const roster = createRosterRefresh(async () => ++reads === 3 ? undefined : 2000);
  await roster.refresh();
  for (let i = 0; i < 2000; i++) roster.poll(true);
  assert.equal(reads, 1);
  roster.poll(false);
  await Promise.resolve();
  assert.equal(reads, 2);
  await roster.refresh();
  roster.poll(true);
  assert.equal(reads, 4);
  const small = createRosterRefresh(async () => { reads++; return 16; });
  await small.refresh();
  small.poll(true);
  assert.equal(reads, 6);
});

test("a large live roster takes admissions from the watcher but never defers a removal", async () => {
  let reads = 0;
  const roster = createRosterRefresh(async () => { reads++; return 2000; });
  await roster.refresh();
  for (let i = 0; i < 2000; i++) roster.event("rtc.participant.admitted", true);
  assert.equal(reads, 1);
  await roster.refresh();
  assert.equal(reads, 2);
  roster.event("rtc.participant.removed", true);
  assert.equal(reads, 3);
  await Promise.resolve();
  roster.event("rtc.participant.admitted", false);
  assert.equal(reads, 4);
});
