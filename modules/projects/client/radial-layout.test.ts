import assert from "node:assert/strict";
import { test } from "node:test";
import { radialLayout } from "./radial-layout.ts";

test("each type has its own branch and the positions stay stable on selection", () => {
  const types = ["task", "file", "booking", "person", "chat", "event"];
  const input = Array.from({ length: 144 }, (_, index) => types[index % types.length]);
  const layout = radialLayout(input);
  assert.deepEqual(layout, radialLayout(input));
  assert.equal(layout.arms.length, types.length);
  assert.deepEqual(layout.arms.map(arm => arm.count), [24, 24, 24, 24, 24, 24]);
  input.forEach((category, index) => assert.equal(layout.arms[layout.positions[index * 3 + 2]].category, category));
});

test("a single large type uses all six arms without dropping or stacking nodes", () => {
  const { positions, arms } = radialLayout(Array.from({ length: 10_000 }, () => "task"));
  assert.equal(arms.length, 6);
  assert.ok(arms.every(arm => Math.abs(arm.count - 10_000 / 6) < 1));
  const points = new Set<string>();
  for (let i = 0; i < positions.length; i += 3) {
    assert.ok(Number.isFinite(positions[i]) && Number.isFinite(positions[i + 1]));
    points.add([positions[i], positions[i + 1]].join("/"));
  }
  assert.equal(points.size, 10_000);
  assert.equal(radialLayout([]).positions.length, 0);
});
