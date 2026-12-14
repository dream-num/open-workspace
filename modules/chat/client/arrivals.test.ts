import assert from "node:assert/strict";
import { test } from "node:test";
import { lastReached, linkedPage, threadSummaries, timelineArrivals } from "./arrivals.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

const message = (position: number) => ({ id: String(position), position });
const page = (positions: number[], newer = false) => ({ messages: positions.map(message), newer });

test("CA11: deep links retain the live tail and expose only disjoint ranges as a gap", async () => {
  for (const size of [50, 200]) {
    const range = (start: number, newer: boolean) => ({ ...page(positions(start), newer), firstPosition: 1, older: false });
    const positions = (start: number) => Array.from({ length: size }, (_, index) => start + index);
    const far = await linkedPage(async target => range(target ? 1 : 1001, Boolean(target)), "1");
    assert.deepEqual(far.gap, { after: size, before: 1001 });
    assert.equal(far.messages.at(-1)?.position, 1000 + size);
    const near = await linkedPage(async target => range(target ? 1 : 2, Boolean(target)), "1");
    assert.equal(near.gap, undefined);
    assert.equal(near.messages.length, size + 1);
  }
});

test("CA11: a clear during linked history loading discards the old root and replies", async () => {
  const cleared = { ...page([]), firstPosition: 80, older: false };
  const opened = await linkedPage(async target => target
    ? { ...page([5, 6], true), firstPosition: 1, older: false, root: message(2) } : cleared, "5");
  assert.deepEqual(opened, cleared);
});

test("RT1: only a consecutive authorized view can advance the cursor without fetching", () => {
  const rendered: number[] = [];
  const stream = timelineArrivals<ReturnType<typeof message>>({
    list: async () => page([]), canRead: () => true, mark: async () => {}, retry: () => false, failed: assert.fail,
    append: batch => rendered.push(...batch.map(item => item.position)),
  });
  assert.equal(stream.accept(0, message(1)), false);
  stream.start([message(5)]);
  assert.equal(stream.accept(4, message(7)), false);
  assert.ok(stream.accept(5, message(8)));
  assert.equal(stream.accept(8, message(8)), false);
  stream.changed();
  assert.equal(stream.accept(8, message(10)), false);
  stream.stop();
  assert.deepEqual(rendered, [8]);
});

test("an event burst before opening and during a read drains every page from the last server cursor", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred<ReturnType<typeof page>>();
  const reads: number[] = [];
  const shown: number[] = [];
  const stream = timelineArrivals({
    list: async (after) => {
      reads.push(after);
      if (after === 0) return pending.promise;
      return after === 2 ? page([3, 4], true) : after === 4 ? page([5]) : page([]);
    },
    append: (messages) => shown.push(...messages.map(({ position }) => position)),
    mark: async () => {}, canRead: () => true, retry: () => false, failed: assert.fail,
  });
  for (let i = 0; i < 500; i++) stream.changed();
  stream.start([]);
  t.mock.timers.tick(80);
  assert.deepEqual(reads, [0]);
  for (let i = 0; i < 500; i++) stream.changed();
  pending.resolve(page([1, 2]));
  await new Promise<void>((resolve) => setImmediate(resolve));
  // A non-empty batch under sustained writes uses the longer catch-up interval.
  t.mock.timers.tick(180);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, [0, 2, 4]);
  assert.deepEqual(shown, [1, 2, 3, 4, 5]);
  stream.stop();
});

test("a pending catch-up holds automatic reads, releases one current marker and respects rewinds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const marks: string[] = [];
  const stream = timelineArrivals({
    list: async () => page([]), append: () => {},
    mark: async id => { marks.push(id); }, canRead: () => true, retry: () => false, failed: assert.fail,
  });
  stream.start([message(2), message(3)], 1);
  stream.rendered(message(2));
  stream.readingSummary(true);
  stream.rendered(message(3));
  t.mock.timers.tick(3_000);
  assert.equal(marks.length, 0);
  stream.readingSummary(false);
  t.mock.timers.tick(200);
  assert.deepEqual([...marks], ["3"]);
  stream.readingSummary(true);
  await stream.markUnread(async () => { marks.push("rewind"); });
  stream.readingSummary(false);
  t.mock.timers.tick(1_000);
  assert.deepEqual(marks, ["3", "rewind"]);
  stream.stop();
});

test("read receipts stay inside the rendered page and coalesce while a previous marker is pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred<void>();
  let focused = true;
  const marked: string[] = [];
  const stream = timelineArrivals({
    list: async () => page([3, 4]), append: () => {},
    mark: async (id) => { marked.push(id); if (id === "2") await pending.promise; },
    canRead: () => focused, retry: () => false, failed: assert.fail,
  });
  stream.start([message(2)], 1);
  stream.rendered(message(2));
  stream.rendered(message(99));
  t.mock.timers.tick(200);
  stream.changed();
  t.mock.timers.tick(80);
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.rendered(message(3)); stream.rendered(message(4));
  pending.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  focused = false;
  t.mock.timers.tick(650);
  assert.deepEqual(marked, ["2"]);
  focused = true;
  stream.rendered(message(4));
  t.mock.timers.tick(650);
  await new Promise<void>((resolve) => setImmediate(resolve));
  stream.rendered(message(4));
  t.mock.timers.tick(1000);
  assert.deepEqual(marked, ["2", "4"]);
  stream.stop();
});

test("closing a timeline while its read is in flight drops the late page and queued receipt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred<ReturnType<typeof page>>();
  const stream = timelineArrivals({
    list: () => pending.promise, append: () => assert.fail("published a closed timeline"),
    mark: async () => assert.fail("marked a closed timeline"), canRead: () => true, retry: () => false, failed: assert.fail,
  });
  stream.start([message(1)]); stream.rendered(message(1)); stream.changed();
  t.mock.timers.tick(80);
  stream.stop();
  pending.resolve(page([2], true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
});

test("a scrolled timeline marks only the last intersecting row, including a partially visible one", () => {
  const rows = [1, 2, 3, 4].map(message);
  const bounds = (row: { position: number }) => ({ top: (row.position - 1) * 50, bottom: row.position * 50 });
  assert.equal(lastReached(rows, { top: 20, bottom: 100 }, bounds)?.id, "2");
  assert.equal(lastReached(rows, { top: 20, bottom: 101 }, bounds)?.id, "3");
  assert.equal(lastReached(rows, { top: 200, bottom: 220 }, bounds), undefined);
  assert.equal(lastReached(rows, { top: 100, bottom: 100 }, bounds), undefined);
});

test("a burst of replies to one root makes one summary request and one trailing request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inFlight = deferred<void>();
  const calls: string[] = [];
  const summaries = threadSummaries(async (root) => { calls.push(root); await inFlight.promise; });
  for (let i = 0; i < 500; i++) summaries.changed("one");
  t.mock.timers.tick(80);
  summaries.changed("two");
  for (let i = 0; i < 500; i++) summaries.changed("one");
  t.mock.timers.tick(500);
  assert.deepEqual(calls, ["one"]);
  inFlight.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(80);
  assert.deepEqual(calls, ["one", "two", "one"]);
  summaries.stop();
});

test("a failed read marker retries without requiring another message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const marks: string[] = [];
  const stream = timelineArrivals({
    list: async () => page([]), append: () => {},
    mark: async (id) => { marks.push(id); if (marks.length === 1) throw new Error("offline"); },
    canRead: () => true, retry: () => true, failed: assert.fail,
  });
  stream.start([message(1)]);
  stream.rendered(message(1));
  t.mock.timers.tick(200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  assert.deepEqual(marks, ["1", "1"]);
  stream.stop();
});

test("RT1: a manual rewind waits for a pending mark and drops the buffered high water mark", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  const pending = deferred<void>();
  const stream = timelineArrivals({
    list: async () => page([]), append() {}, canRead: () => true, retry: () => false, failed: assert.fail,
    mark: async id => { sent.push(id); await pending.promise; },
  });
  stream.start([message(2), message(3)]);
  stream.rendered(message(2));
  t.mock.timers.tick(200);
  stream.rendered(message(3));
  const rewind = stream.markUnread(async () => { sent.push("rewind"); });
  assert.deepEqual(sent, ["2"]);
  pending.resolve();
  await rewind;
  stream.rendered(message(3));
  t.mock.timers.tick(1000);
  assert.deepEqual(sent, ["2", "rewind"]);
  assert.ok(stream.accept(3, message(4)));
  stream.rendered(message(4));
  t.mock.timers.tick(200);
  assert.deepEqual(sent, ["2", "rewind", "4"]);
  stream.stop();
});

test("RT1: catch-up is atomic and never covers a different local cursor", () => {
  const shown: number[][] = [];
  const stream = timelineArrivals<ReturnType<typeof message>>({
    list: async () => page([]), append: rows => shown.push(rows.map(row => row.position)),
    mark: async () => {}, canRead: () => true, retry: () => false, failed: assert.fail,
  });
  stream.start([message(5)]);
  assert.ok(!stream.accept(10, message(13), { after: 4, messages: [message(10)] }));
  assert.ok(!stream.accept(10, message(13), { after: 5, messages: [message(9)] }));
  assert.ok(!stream.accept(10, message(13), { after: 5, messages: [message(12), message(10)] }));
  assert.ok(stream.accept(10, message(13), { after: 5, messages: [message(8), message(10)] }));
  assert.ok(!stream.accept(10, message(13), { after: 5, messages: [message(8), message(10)] }));
  assert.deepEqual(shown, [[8, 10, 13]]);
  stream.stop();
});
