import assert from "node:assert/strict";
import { test } from "node:test";
import { overlap } from "./booking-overlap.ts";

test("only distinct occurrences on one resource overlap and hypothetical changes are local", () => {
  const hour = 3_600_000;
  const a = { key: "r1", occurrence: "launch", project: { id: "a" }, start: 14 * hour, end: 16 * hour };
  const b = { key: "r1", occurrence: "delivery", project: { id: "b" }, start: 15 * hour, end: 17 * hour };
  assert.deepEqual(overlap([a, b]), { start: 15 * hour, end: 16 * hour });
  assert.equal(overlap([a, b], -60), undefined);
  assert.equal(a.start, 14 * hour);
  assert.equal(overlap([a, { ...b, key: "r2" }]), undefined);
  assert.equal(overlap([a, { ...b, occurrence: a.occurrence }]), undefined);
  assert.equal(overlap([a, { ...b, start: a.end }]), undefined);
});
