import assert from "node:assert/strict";
import { test } from "node:test";
import { processCores, processSnapshot } from "./meet-workers.ts";

test("CPU accounting separates nested browsers and workers from other programs without recording names", () => {
  const start = processSnapshot(() => `  3 2  00:01.50
  2 1  00:00.00
  1 0  1-00:00:00
  4 0  90:59.75
  5 0  00:06.00
  6 1  00:00.00`, 1, () => 500);
  const end = processSnapshot(() => `1 0 1-00:00:01
  2 1 00:01.00
  3 2 00:02.00
  4 0 91:00.25
  5 0 00:00.00
  6 0 00:04.00
  7 0 00:05.00`, 1, () => 2500);
  assert.deepEqual(processCores(start, end), { drill: 1.25, outside: 0.25 });
  assert.equal(processCores(start, start), undefined);
});
