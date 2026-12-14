import assert from "node:assert/strict";
import { test } from "node:test";
import { backgroundBudget } from "./background-budget.ts";

test("brief stalls do not change resolution, sustained delay sheds load and recovery takes longer", () => {
  const budget = backgroundBudget(8);
  function observe(count: number, ms: number) {
    for (let i = 0; i < count; i++) budget.observe(ms);
    return budget.current().width;
  }
  assert.equal(observe(2, 120), 1280);
  assert.equal(observe(1, 10), 1280);
  assert.equal(observe(3, 120), 960);
  assert.equal(observe(3, 120), 640);
  assert.equal(observe(29, 20), 640);
  assert.equal(observe(1, 20), 960);
  assert.equal(observe(30, 20), 1280);
});

test("small devices keep headroom for audio even after recovery", () => {
  const budget = backgroundBudget(4);
  assert.equal(budget.current().frames, 25);
  for (let i = 0; i < 3; i++) budget.observe(150);
  assert.equal(budget.current().frames, 15);
  for (let i = 0; i < 90; i++) budget.observe(5);
  assert.equal(budget.current().width, 960);
});
