import assert from "node:assert/strict";
import test from "node:test";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { credentialReads, primaryBatch } from "./credential-reads.ts";
import type { Queryable } from "./database.ts";

test("primary reads bound the sum of page sizes and keep a caller's snapshot together", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const lookup = primaryBatch(primary, async (_on, _partition, sizes: number[]) => sizes, size => size);
  const pages = await Promise.all([100, 100, 20, 10, 118, 1].map(size => lookup(primary, "", size)));
  assert.deepEqual(pages, [[100, 20], [100, 20], [100, 20], [10, 118], [10, 118], [1]]);
});

test("only simultaneous primary credential reads in the same partition share a statement", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const transaction = { ...primary };
  const calls: [Queryable, string, string[]][] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const lookup = credentialReads(primary, async (on, partition, keys) => {
    calls.push([on, partition, keys]);
    if (calls.length === 1) await hold;
    return new Map(keys.map(key => [key, partition + key]));
  });
  await checkingLiveCredentials.run(true, async () => {
    const first = Promise.all(["a", "b", "a"].map(key => lookup(primary, "one", key)));
    await Promise.resolve();
    const next = await Promise.all([lookup(primary, "one", "a"), lookup(primary, "two", "a")]);
    release();
    assert.deepEqual(await first, ["onea", "oneb", "onea"]);
    assert.deepEqual(next, ["onea", "twoa"]);
    await Promise.all([lookup(transaction, "one", "a"), lookup(transaction, "one", "b")]);
  });
  await Promise.all([lookup(primary, "one", "a"), lookup(primary, "one", "b")]);
  assert.deepEqual(calls.map(([on, partition, keys]) => [on === primary, partition, keys]), [
    [true, "one", ["a", "b"]], [true, "one", ["a"]], [true, "two", ["a"]],
    [false, "one", ["a"]], [false, "one", ["b"]], [true, "one", ["a", "b"]],
  ]);
});

test("RT1: Live credentials combine two pages per lane without joining a different lane or transaction", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const transaction = { ...primary };
  const queries: string[][] = [];
  const lookup = credentialReads(primary, async (on, _, keys) => {
    queries.push([on === primary ? "primary" : "transaction", ...keys]);
    return new Map(keys.map(key => [key, key]));
  });
  const background = checkingLiveCredentials.run("refresh", () =>
    Promise.all(Array.from({ length: 257 }, (_, i) => lookup(primary, "web", String(i)))));
  const foreground = checkingLiveCredentials.run("delivery", () =>
    Promise.all([lookup(primary, "web", "0"), lookup(primary, "web", "0"), lookup(transaction, "web", "1")]));
  const ordinary = lookup(primary, "web", "0");
  assert.equal((await background).length, 257);
  assert.deepEqual(await foreground, ["0", "0", "1"]);
  assert.equal(await ordinary, "0");
  assert.deepEqual(queries.map(q => q.length - 1).sort((a, b) => a - b), [1, 1, 1, 1, 256]);
  assert.equal(queries.filter(q => q[1] === "0").length, 3);
  assert.deepEqual(queries.find(q => q[0] === "transaction"), ["transaction", "1"]);
});

test("RT1: partial dedicated checks can join across microtasks even on a quiet primary", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const batches: string[][] = [];
  const read = credentialReads(primary, async (_on, _partition, keys) => {
    batches.push(keys);
    return new Map(keys.map(key => [key, key]));
  });
  await checkingLiveCredentials.run("delivery", async () => {
    const first = read(primary, "web", "a");
    await Promise.resolve();
    assert.deepEqual(await Promise.all([first, read(primary, "web", "b")]), ["a", "b"]);
    await read(primary, "web", "a");
  });
  assert.deepEqual(batches, [["a", "b"], ["a"]]);
});

test("RT1: concurrent HTTP reads share one bounded statement and never an in-flight result", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const sizes: number[] = [];
  let notify!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const lookup = credentialReads(primary, async (_on, partition, keys) => {
    sizes.push(keys.length);
    if (sizes.length === 1) {
      notify();
      await resume;
      return new Map(keys.map(key => [key, "before"]));
    }
    return new Map(keys.map(key => [key, partition]));
  });
  const first = Promise.all(Array.from({ length: 129 }, (_, i) => lookup(primary, "after", String(i))));
  await started;
  assert.equal(await lookup(primary, "after", "0"), "after");
  assert.equal(await lookup(primary, "other", "0"), "other");
  release();
  const values = await first;
  assert.equal(values[0], "before");
  assert.equal(values[128], "after");
  // The 129th key is still pending when the first statement starts. It can
  // share the next query with the fresh lookup of key 0.
  assert.deepEqual(sizes, [128, 2, 1]);
});

test("RT1: a failed primary snapshot cannot poison the next group", async () => {
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const calls: string[][] = [];
  let notify!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const previous = new Promise<void>(resolve => { release = resolve; });
  const lookup = credentialReads(primary, async (_on, partition, keys) => {
    calls.push(keys);
    if (calls.length === 1) {
      notify();
      await previous;
      throw new Error("First read failed");
    }
    return new Map(keys.map(key => [key, partition]));
  });
  const failed = assert.rejects(lookup(primary, "one", "a"), /First read failed/);
  await started;
  const next = Promise.all(["a", "b", "a"].map(key => lookup(primary, "one", key)));
  release();
  await failed;
  assert.deepEqual(await next, ["one", "one", "one"]);
  assert.deepEqual(calls, [["a"], ["a", "b"]]);
});

test("RT1: a slow partition groups the next wave without reusing a started read", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started: string[][] = [];
  const read = primaryBatch(primary, async (_on, _partition, keys: string[]) => {
    started.push(keys);
    if (started.length === 1) await blocked;
    return keys;
  });
  const first = read(primary, "workspace", "a");
  await new Promise<void>(resolve => setImmediate(resolve));
  const next = read(primary, "workspace", "a");
  assert.deepEqual(await read(primary, "other", "b"), ["b"]);
  const joined = read(primary, "workspace", "c");
  assert.deepEqual(started, [["a"], ["b"]]);
  context.mock.timers.tick(3);
  assert.deepEqual(await next, ["a", "c"]);
  assert.deepEqual(await joined, ["a", "c"]);
  release();
  assert.deepEqual(await first, ["a"]);
  assert.deepEqual(await read(primary, "workspace", "d"), ["d"]);
});

test("RT1: Live credentials under contention join the next primary lookup, never an earlier proof", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const calls: string[][] = [];
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const read = credentialReads(primary, async (_on, _partition, keys) => {
    calls.push(keys);
    const first = calls.length === 1;
    if (first) await held;
    return new Map(keys.map(key => [key, first]));
  });
  await checkingLiveCredentials.run(true, async () => {
    const first = read(primary, "web", "a");
    const busy = primaryBatch(primary, async () => held);
    const outstanding = Array.from({ length: 7 }, (_, i) => busy(primary, String(i), "key"));
    await Promise.resolve();
    const next = read(primary, "web", "a");
    await Promise.resolve();
    const other = read(primary, "web", "b");
    context.mock.timers.tick(3);
    assert.deepEqual(await Promise.all([next, other]), [false, false]);
    resume();
    assert.equal(await first, true);
    await Promise.all(outstanding);
    assert.deepEqual(calls, [["a"], ["a", "b"]]);
  });
});

test("RT1: waiting writers give a small Live shard a collection window before its first checkout", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let waiting = true;
  const primary: Queryable = { query() { throw new Error("Unexpected SQL"); }, congested: () => waiting };
  const pages: string[][] = [];
  const read = primaryBatch(primary, async (_on, _partition, keys: string[]) => {
    pages.push(keys);
    return keys;
  });
  await checkingLiveCredentials.run(true, async () => {
    const first = read(primary, "web", "a");
    await Promise.resolve();
    const second = read(primary, "web", "b");
    assert.deepEqual(pages, []);
    context.mock.timers.tick(3);
    assert.deepEqual(await first, ["a", "b"]);
    assert.equal(await second, await first);
    waiting = false;
    assert.deepEqual(await read(primary, "web", "a"), ["a"]);
    assert.deepEqual(pages, [["a", "b"], ["a"]]);
  });
});

test("RT1: a busy pool combines polls, flushes full pages and leaves a second pool independent", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const busy: Queryable = { query() { throw new Error("Unexpected SQL"); } };
  const idle = { ...busy };
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const started: string[][] = [];
  const load = (primary: Queryable) => primaryBatch(primary, async (_on, partition, keys: string[]) => {
    if (partition === "held") await held;
    else started.push(keys);
    return keys;
  });
  const blockers = Array.from({ length: 8 }, () => load(busy)(busy, "held", "input"));
  const read = load(busy);
  const first = read(busy, "workspace", "a");
  assert.deepEqual(await load(idle)(idle, "workspace", "outside"), ["outside"]);
  const next = read(busy, "workspace", "b");
  const full = Array.from({ length: 128 }, (_, i) => read(busy, "full", String(i)));
  assert.equal((await full[0]).length, 128);
  assert.equal(started.length, 2);
  context.mock.timers.tick(3);
  assert.deepEqual(await first, ["a", "b"]);
  assert.deepEqual(await next, ["a", "b"]);
  resume();
  await Promise.all(blockers);
  assert.deepEqual(await read(busy, "workspace", "fresh"), ["fresh"]);
});
