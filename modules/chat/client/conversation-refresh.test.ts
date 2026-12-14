import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationRefresh, type Activity } from "./conversation-refresh.ts";

const update = (id: string, lastActivityAt = 0): Activity => ({ id, lastActivityAt, unread: 1, mentions: 0, threadUnread: 0, readPosition: 0 });
const row = (id: string, pinnedAt?: number) => ({ ...update(id), kind: "space" as const, pinnedAt });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("RT1: a live activity patch cannot add an unknown room or overtake an invalidation", async () => {
  const shown: number[] = [];
  const feed = conversationRefresh({
    index: async () => assert.fail("unexpected index"),
    list: async () => [row("a")], activity: async () => [], reloadExtras() {},
    show: rows => shown.push(rows[0].lastActivityAt),
  });
  feed.reload();
  await flush();
  assert.equal(feed.apply(update("b", 2)), false);
  assert.ok(feed.apply(update("a", 3)));
  assert.equal(feed.apply(update("a", 2)), false);
  feed.changed("a");
  assert.equal(feed.apply(update("a", 5)), false);
  feed.stop();
  assert.deepEqual(shown, [0, 3]);
});

test("RT1: a burst updates only the changed rows, removes inaccessible rooms and keeps the pinned order", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const batches: string[][] = [];
  const shown: string[][] = [];
  let extras = 0;
  const feed = conversationRefresh({
    index: async () => assert.fail("unexpected index"),
    list: async ({ ids }) => ids ? ids.map(id => row(id)) : [row("pin", 1), row("old"), row("lost")],
    activity: async ids => {
      batches.push(ids);
      return [update("new", 4), update("old", 5)];
    },
    reloadExtras() { extras++; },
    show: rows => shown.push(rows.map(entry => entry.id)),
  });
  feed.reload();
  await flush();
  for (let i = 0; i < 100; i++) feed.changed("old");
  feed.changed("lost");
  feed.changed("new");
  t.mock.timers.tick(150);
  await flush();
  assert.deepEqual(batches, [["old", "lost", "new"]]);
  assert.deepEqual(shown.at(-1), ["pin", "old", "new"]);
  assert.equal(extras, 1);
  feed.changed();
  t.mock.timers.tick(150);
  await flush();
  assert.equal(extras, 2);
  feed.stop();
});

test("RT1: keep the first page if the full list fails and reconcile on the next event", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const counts: number[] = [];
  let failed = false;
  const feed = conversationRefresh({
    index: async () => Array.from({ length: 70 }, (_, i) => String(i)),
    async list({ limit, ids }) {
      if (!limit && !failed) {
        failed = true;
        throw Error("interrupted");
      }
      return ids ? ids.map(id => row(id)) : Array.from({ length: limit! }, (_, n) => row(String(n)));
    },
    activity: async () => assert.fail("patched an incomplete list"),
    reloadExtras() {},
    show: rows => counts.push(rows.length),
  });
  feed.reload();
  await flush();
  assert.deepEqual(counts, [50]);
  feed.changed("65");
  t.mock.timers.tick(150);
  await flush();
  assert.deepEqual(counts, [50, 50, 70]);
  feed.stop();
});

test("RT1: changing accounts discards an in-flight list and queued activity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const feed = conversationRefresh({
    index: async () => assert.fail("unexpected index"),
    list: async () => [row("old")],
    activity: async () => assert.fail("read after close"),
    reloadExtras() {},
    show: () => assert.fail("exposed the previous account"),
  });
  feed.reload();
  feed.changed("old");
  feed.stop();
  await flush();
  t.mock.timers.tick(1000);
});

test("RT1: a changing long list checks the new index and refreshes in bounded pages", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: number[] = [], patches: string[][] = [];
  const shown: string[][] = [];
  const ids = Array.from({ length: 253 }, (_, i) => String(i));
  const feed = conversationRefresh({
    index: async () => ids.slice(1),
    list: async filter => {
      const selected = filter.ids ?? ids.slice(0, filter.limit);
      requests.push(selected.length);
      // A member was removed between the index and the detail page.
      return selected.filter(id => id !== "200").map(id => row(id));
    },
    async activity(batch) {
      patches.push(batch);
      return batch.map(id => update(id, 1));
    },
    show: rows => shown.push(rows.map(r => r.id)),
    reloadExtras() {},
  });
  feed.reload();
  await flush();
  assert.deepEqual(requests, [50, 100, 100, 3]);
  assert.deepEqual(shown.map(list => list.length), [50, 251]);
  assert.ok(!shown[1].includes("0") && !shown[1].includes("200"));
  for (const id of ids.slice(1, 152)) {
    feed.changed(id);
    feed.changed(id);
  }
  t.mock.timers.tick(150);
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(patches.map(batch => batch.length), [100, 51]);
  assert.deepEqual(patches.flat(), ids.slice(1, 152));
  assert.deepEqual(requests, [50, 100, 100, 3]);
  feed.stop();
});

test("RT1: a membership invalidation supersedes an unfinished index", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: (ids: string[]) => void;
  const index = new Promise<string[]>(resolve => { release = resolve; });
  const shown: number[] = [];
  const feed = conversationRefresh({
    index: () => index,
    list: async ({ ids }) => {
      assert.equal(ids, undefined);
      return shown.length ? [] : Array.from({ length: 50 }, (_, i) => row(String(i)));
    },
    activity: async () => assert.fail("unexpected patch"),
    show: rows => shown.push(rows.length),
    reloadExtras() {},
  });
  feed.reload();
  await flush();
  feed.changed();
  release(["stale"]);
  await flush();
  t.mock.timers.tick(150);
  await flush();
  feed.stop();
  assert.deepEqual(shown, [50, 0]);
});

test("RT1: an older API can still fill the list during a rolling upgrade", async () => {
  const shown: number[] = [];
  const feed = conversationRefresh({
    index: async () => undefined,
    list: async ({ limit }) => Array.from({ length: limit ?? 57 }, (_, n) => row(String(n))),
    activity: async () => assert.fail("unexpected patch"),
    show: rows => shown.push(rows.length),
    reloadExtras() {},
  });
  feed.reload();
  await flush();
  feed.stop();
  assert.deepEqual(shown, [50, 57]);
});
