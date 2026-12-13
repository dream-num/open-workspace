import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveEdge } from "./live-edge.ts";

test("simultaneous listeners share one fetch and an expired part cannot be retrieved", async () => {
  let reads = 0;
  const edge = createLiveEdge(async name => Buffer.from(name + ++reads));
  edge.update({ first: 0, end: 2 });
  for (const name of ["../0.m4s", "00.m4s", "-1.m4s", "2.m4s", "index.m3u8?"]) assert.equal(await edge.read(name), undefined);
  const answers = await Promise.all(Array.from({ length: 100 }, () => edge.read("0.m4s")));
  assert.equal(reads, 1);
  assert.ok(answers.every(part => part?.toString() === "0.m4s1"));
  const init = await edge.read("init.mp4");
  const old = await edge.read("index.m3u8");
  edge.update({ first: 1, end: 3 });
  edge.update({ first: 0, end: 2 });
  assert.equal(await edge.read("0.m4s"), undefined);
  assert.equal(await edge.read("init.mp4"), init);
  assert.notEqual(await edge.read("index.m3u8"), old);
  assert.equal(reads, 4);
});

test("revocation cancels pending responses and a failed fetch can be retried", async () => {
  let reads = 0;
  const edge = createLiveEdge(async () => {
    if (++reads === 1) throw new Error("unavailable");
    if (reads === 2) return;
    return Buffer.from(String(reads));
  });
  edge.update({ first: 0, end: 1 });
  await assert.rejects(edge.read("init.mp4"));
  assert.equal(await edge.read("init.mp4"), undefined);
  assert.equal((await edge.read("init.mp4"))?.toString(), "3");
  const stale = edge.read("index.m3u8");
  edge.update({ first: 0, end: 2 });
  assert.equal((await stale)?.toString(), "5");
  const pending = edge.read("1.m4s");
  edge.update(undefined);
  assert.equal(await pending, undefined);
  edge.update({ first: 0, end: 3 });
  assert.equal(await edge.read("init.mp4"), undefined);
});
