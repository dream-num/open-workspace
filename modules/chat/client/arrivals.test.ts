import assert from "node:assert/strict";
import { test } from "node:test";
import { timelineArrivals } from "./arrivals.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

const message = (position: number) => ({ id: String(position), position });
const page = (positions: number[], newer = false) => ({ messages: positions.map(message), newer });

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
  t.mock.timers.tick(80);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, [0, 2, 4]);
  assert.deepEqual(shown, [1, 2, 3, 4, 5]);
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
  t.mock.timers.tick(200);
  assert.deepEqual(marked, ["2"]);
  focused = true;
  stream.rendered(message(4));
  t.mock.timers.tick(200);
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
