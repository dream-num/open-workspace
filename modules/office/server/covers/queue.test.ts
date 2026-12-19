import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CoverSource } from "@open-workspace/server-core/documents";
import type { BlobStorage, StoredBlob } from "@open-workspace/server-core/storage";
import { coverClient } from "./client.ts";
import { createCoverQueue } from "./queue.ts";
import { createCoverStore } from "./store.ts";

const PNG_A = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const PNG_B = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAASUVORK5CYII=", "base64");
const WEBP_A = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");

function memoryArea(): BlobStorage {
  const map = new Map<string, Buffer>();
  return {
    granularity: 1,
    async begin(key) {
      const chunks: Buffer[] = [];
      return {
        state: { key, offset: 0, store: {} },
        async write(bytes) {
          for await (const chunk of bytes) chunks.push(Buffer.from(chunk));
          return { key, offset: Buffer.concat(chunks).byteLength, store: {} };
        },
        async commit() {
          if (map.has(key)) throw new WorkspaceError("conflict", "This object key has already been committed.");
          const data = Buffer.concat(chunks);
          map.set(key, data);
          return { size: data.byteLength, sha256: "test" };
        },
        async abort() {},
      };
    },
    async resume() { throw new Error("unused"); },
    async read(key) {
      const data = map.get(key);
      if (!data) throw new Error(`missing ${key}`);
      return Readable.from([data]);
    },
    async stat(key): Promise<StoredBlob | undefined> {
      const data = map.get(key);
      return data ? { key, size: data.byteLength, modifiedAt: Date.now() } : undefined;
    },
    async copy() { return undefined; },
    async remove(key) { map.delete(key); },
    async *list() {
      for (const [key, data] of map.entries()) yield { key, size: data.byteLength, modifiedAt: Date.now() };
    },
    async abandon() { return 0; },
  };
}

test("CoverStore persists covers in BlobStorage, invalidates old revisions, and cleans up on remove", async () => {
  const area = memoryArea();
  const store = createCoverStore(area);

  assert.equal(await store.has("ws1", "f1"), false);
  assert.equal(await store.read("ws1", "f1", 100), undefined);

  await store.write("ws1", "f1", 100, { bytes: PNG_A, contentType: "image/png", crop: "0,0,10,10" });
  assert.equal(await store.has("ws1", "f1"), true);
  const hit = await store.read("ws1", "f1", 100);
  assert.deepEqual(hit, { bytes: PNG_A, contentType: "image/png", crop: "0,0,10,10", revision: 100 });
  assert.equal(await store.read("ws1", "f1", 200), undefined, "stale revision misses cache");

  // Writing revision 200 persists cleanly under write-once storage and removes revision 100's blobs.
  await store.write("ws1", "f1", 200, { bytes: PNG_B, contentType: "image/png" });
  // Re-writing the same revision 200 is idempotent under write-once storage.
  await store.write("ws1", "f1", 200, { bytes: PNG_B, contentType: "image/png" });
  const hit2 = await store.read("ws1", "f1", 200);
  assert.deepEqual(hit2, { bytes: PNG_B, contentType: "image/png", revision: 200 });
  const keys: string[] = [];
  for await (const item of area.list()) keys.push(item.key);
  assert.equal(keys.length, 1, `expected only latest png (no crop), got: ${keys.join(", ")}`);

  await store.remove("ws1", "f1");
  assert.equal(await store.has("ws1", "f1"), false);
  const afterRemove: string[] = [];
  for await (const item of area.list()) afterRemove.push(item.key);
  assert.equal(afterRemove.length, 0);

  // Out-of-order older revision write must never delete a newer persisted revision.
  await store.write("ws1", "f2", 200, { bytes: PNG_B, contentType: "image/png", crop: "0,0,2,2" });
  await store.write("ws1", "f2", 100, { bytes: PNG_A, contentType: "image/png" });
  assert.deepEqual(await store.read("ws1", "f2", 200), { bytes: PNG_B, contentType: "image/png", crop: "0,0,2,2", revision: 200 });

  // WebP covers persist and read back with image/webp; sweepStale removes older revisions across restarts.
  const afterRestart = createCoverStore(area);
  await afterRestart.write("ws1", "f2", 300, { bytes: WEBP_A, contentType: "image/webp" });
  assert.deepEqual(await afterRestart.read("ws1", "f2", 300), { bytes: WEBP_A, contentType: "image/webp", revision: 300 });
  const swept = await afterRestart.sweepStale();
  assert.ok(swept >= 3, `expected stale rev 100/200 png + crop blobs swept, got ${swept}`);
  const remaining: string[] = [];
  for await (const item of area.list()) remaining.push(item.key);
  assert.equal(remaining.length, 1, `only latest webp should remain after sweep, got: ${remaining.join(", ")}`);
});

test("a legacy form cover refreshes once at the same revision when the renderer is available", async () => {
  const area = memoryArea();
  const source: CoverSource = { id: "survey", kind: "form", name: "Survey", revision: 4, protected: false, inTrash: false };
  await createCoverStore(area).write("ws", source.id, source.revision, { bytes: WEBP_A, contentType: "image/webp" });
  let renders = 0;
  const start = (available: boolean, current = source) => createCoverQueue({
    store: createCoverStore(area),
    loadSource: async () => current,
    renderSource: async () => {
      if (!available) return coverClient().render("form", {});
      renders++;
      return { bytes: PNG_B, contentType: "image/png" };
    },
  });
  assert.deepEqual((await start(false).getOrRender("ws", source.id, source)).bytes, WEBP_A);
  await assert.rejects(start(false, { ...source, protected: true }).getOrRender("ws", source.id, source));
  await assert.rejects(start(false, { ...source, revision: 5 }).getOrRender("ws", source.id, source));
  const queue = start(true);
  const cover = await queue.getOrRender("ws", source.id, source);
  assert.equal(cover.revision, source.revision);
  assert.deepEqual(cover.bytes, PNG_B);
  assert.deepEqual(await start(true).getOrRender("ws", source.id, source), cover);
  assert.equal(renders, 1);
  await queue.remove("ws", source.id);
  assert.equal(await createCoverStore(area).has("ws", source.id), false);
});

test("CoverQueue never persists a cover if remove() races with an in-flight render", async () => {
  const area = memoryArea();
  const store = createCoverStore(area);
  let releaseRender!: () => void;
  const renderBlocked = new Promise<void>((resolve) => { releaseRender = resolve; });
  const source: CoverSource = { id: "race-1", kind: "doc", name: "Secret", revision: 1, protected: false, inTrash: false, snapshot: { body: "v1" } };

  const queue = createCoverQueue({
    store,
    debounceMs: 50,
    loadSource: async () => source,
    renderSource: async () => {
      await renderBlocked;
      return { bytes: PNG_A, contentType: "image/png" };
    },
  });

  const pending = queue.getOrRender("ws1", "race-1", source);
  await new Promise((r) => setTimeout(r, 15));
  await queue.remove("ws1", "race-1");
  releaseRender();
  await pending;
  assert.equal(await store.has("ws1", "race-1"), false, "removed file cover must not be resurrected by in-flight render");
  queue.close();
});

test("CoverQueue never persists a cover if live source becomes protected mid-render (folder protection / cross-node)", async () => {
  const area = memoryArea();
  const store = createCoverStore(area);
  let releaseRender!: () => void;
  const renderBlocked = new Promise<void>((resolve) => { releaseRender = resolve; });
  let protectedNow = false;
  const source: CoverSource = { id: "race-2", kind: "doc", name: "FolderChild", revision: 1, protected: false, inTrash: false, snapshot: { body: "v1" } };

  const queue = createCoverQueue({
    store,
    debounceMs: 50,
    loadSource: async () => ({ ...source, protected: protectedNow }),
    renderSource: async () => {
      await renderBlocked;
      return { bytes: PNG_A, contentType: "image/png" };
    },
  });

  const pending = queue.getOrRender("ws1", "race-2", source);
  await new Promise((r) => setTimeout(r, 15));
  protectedNow = true;
  releaseRender();
  await assert.rejects(() => pending, /protected/i);
  assert.equal(await store.has("ws1", "race-2"), false, "mid-render folder/cross-node protection must block persistence");
  queue.close();
});

test("a save during the first render publishes the latest cover without waiting for an editor to open", async t => {
  const store = createCoverStore(memoryArea());
  const first: CoverSource = { id: "budget", kind: "sheet", name: "Budget", revision: 1, protected: false, inTrash: false, snapshot: { title: "Draft" } };
  const latest = { ...first, revision: 2, snapshot: { title: "Reviewed" } };
  const queue = createCoverQueue({
    store, concurrency: 1,
    loadSource: async () => latest,
    renderSource: async source => ({ bytes: source.revision === first.revision ? PNG_A : PNG_B, contentType: "image/png" }),
  });
  t.after(() => queue.close());
  const cover = await queue.getOrRender("ws", first.id, first);
  assert.equal(cover.revision, latest.revision);
  assert.deepEqual(cover.bytes, PNG_B);
  assert.equal(await store.read("ws", first.id, first.revision), undefined);
  assert.deepEqual((await store.read("ws", latest.id, latest.revision))?.bytes, PNG_B);
});

test("CoverQueue renders missing covers immediately, debounces continuous saves, and deduplicates concurrent requests", async () => {
  const store = createCoverStore(memoryArea());
  let renders = 0;
  let current: CoverSource = { id: "f1", kind: "doc", name: "Notes", revision: 1, protected: false, inTrash: false, snapshot: { body: "v1" } };

  const queue = createCoverQueue({
    store,
    debounceMs: 80,
    maxWaitMs: 300,
    loadSource: async () => current,
    renderSource: async (source) => {
      renders++;
      await new Promise((r) => setTimeout(r, 25));
      return { bytes: source.revision === 1 ? PNG_A : PNG_B, contentType: "image/png", crop: "0,0,1,1" };
    },
  });

  // 1. Concurrent getOrRender calls for the same revision share a single render.
  const [first, second] = await Promise.all([
    queue.getOrRender("ws1", "f1", current),
    queue.getOrRender("ws1", "f1", current),
  ]);
  assert.equal(renders, 1);
  assert.deepEqual(first, second);

  // 2. Subsequent getOrRender hits the persistent store with zero extra renders.
  const cached = await queue.getOrRender("ws1", "f1", current);
  assert.equal(renders, 1);
  assert.deepEqual(cached.bytes, PNG_A);

  // 3. Burst of saves while a cover already exists coalesces into ONE debounced render.
  current = { ...current, revision: 2, snapshot: { body: "v2" } };
  queue.schedule("ws1", "f1", "save");
  await new Promise((r) => setTimeout(r, 30));
  current = { ...current, revision: 3, snapshot: { body: "v3" } };
  queue.schedule("ws1", "f1", "save");
  assert.equal(renders, 1, "debounced save has not fired yet");

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(renders, 2, "burst of continuous saves coalesced into one render");
  const latest = await store.read("ws1", "f1", 3);
  assert.deepEqual(latest?.bytes, PNG_B);

  // 4. First-ever save for a new file with no cover renders immediately without waiting for debounceMs.
  current = { id: "f2", kind: "doc", name: "Fresh", revision: 10, protected: false, inTrash: false, snapshot: { body: "fresh" } };
  queue.schedule("ws1", "f2", "save");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(renders, 3, "missing cover rendered immediately without waiting for debounce");
  assert.ok(await store.read("ws1", "f2", 10));

  queue.close();
});

test("simultaneous grid requests share render capacity and one draw per revision", async () => {
  let active = 0, peak = 0, draws = 0;
  const sources = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), kind: "site", name: "Site", revision: 1, protected: false, inTrash: false,
  }));
  const queue = createCoverQueue({
    store: createCoverStore(memoryArea()),
    loadSource: async (_workspace, id) => sources.find(source => source.id === id),
    renderSource: async () => {
      draws++;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { bytes: WEBP_A, contentType: "image/webp" };
    },
  });
  try {
    const results = await Promise.all([...sources, ...sources].map(source => queue.getOrRender("ws1", source.id, source)));
    assert.equal(peak, 2);
    assert.equal(draws, sources.length);
    assert.ok(results.every(image => image.contentType === "image/webp"));
  } finally { queue.close(); }
});
