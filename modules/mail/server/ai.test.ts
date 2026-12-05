import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeBusy } from "./ai.ts";

test("mergeBusy handles empty, zero-length, inverted, and overlapping intervals safely", () => {
  assert.deepEqual(mergeBusy([]), []);
  assert.deepEqual(mergeBusy([{ start: 1000, end: 1000 }]), []);
  assert.deepEqual(mergeBusy([{ start: 2000, end: 1000 }, { start: 500, end: 500 }]), []);
  assert.deepEqual(
    mergeBusy([
      { start: 300, end: 300 },
      { start: 200, end: 400 },
      { start: 100, end: 250 },
      { start: 500, end: 600 },
      { start: 600, end: 700 },
    ]),
    [
      { start: 100, end: 400 },
      { start: 500, end: 700 },
    ],
  );
});
