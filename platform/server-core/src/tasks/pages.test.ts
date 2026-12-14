import assert from "node:assert/strict";
import { test } from "node:test";
import { collectPage } from "./pages.ts";

test("W14: pages serialize only within the scope and correlate results, even after a rollback", async () => {
  const next: Promise<number>[] = [];
  const pages: string[] = [];
  const submit = collectPage<number, number>(2, async (scope, entries): Promise<number[]> => {
    pages.push(scope + "/" + entries.join(","));
    if (entries[0] === 1) {
      next.push(submit("a", 3), submit("a", 4), submit("a", 5));
      assert.equal(await submit("b", 9), 18);
      assert.deepEqual(pages, ["a/1,2", "b/9"]);
      throw new Error("rolled back");
    }
    return entries.map(value => value * 2);
  });
  const first = submit("a", 1), second = submit("a", 2);
  await Promise.all([assert.rejects(first, /rolled back/), assert.rejects(second, /rolled back/)]);
  assert.deepEqual(await Promise.all(next), [6, 8, 10]);
  assert.deepEqual(pages, ["a/1,2", "b/9", "a/3,4", "a/5"]);
});

test("W14: a short result cannot acknowledge a different task or poison a retry", async () => {
  assert.throws(() => collectPage(0, async () => []), RangeError);
  const submit = collectPage<number, number>(8, async (_, entries) => entries.length > 1 ? [1] : entries);
  await Promise.all([assert.rejects(submit("a", 1), /one result/), assert.rejects(submit("a", 2), /one result/)]);
  assert.equal(await submit("a", 2), 2);
});
