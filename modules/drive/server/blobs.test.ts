import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { blobOf, byteRange, releasing, sweepBlobs } from "./blobs.ts";
import { memoryFiles } from "./memory.ts";

/* The bytes of files and the rows that name them (DRV-09): what goes when, and what never goes. */

async function put(blobs: BlobStorage, key: string, text: string) {
  const pending = await blobs.begin(key);
  await pending.write([Buffer.from(text)], { final: true });
  return pending.commit();
}
const keys = async (blobs: BlobStorage) => { const found: string[] = []; for await (const { key } of blobs.list()) found.push(key); return found.sort(); };
const entry = (id: string) => ({ id, name: id, kind: "upload", parentId: null, createdAt: 1, modifiedAt: 1 });

test("bytes a change stops naming go once it commits, and stay when it fails", async () => {
  const blobs = memoryBlobStores().area("blobs");
  const freed: string[] = [];
  const repository = releasing(memoryFiles(), async (removed) => { freed.push(...removed); for (const key of removed) await blobs.remove(key); });
  await repository.put("default", "ada", entry("u1"));
  await put(blobs, "u1.a", "first");
  await repository.putContent("default", "u1", { kind: "bytes", blob: "u1.a" });
  await put(blobs, "u1.b", "second");
  // A change that fails keeps what the row named, and frees nothing.
  await assert.rejects(repository.atomically(async (store) => {
    await store.putContent("default", "u1", { kind: "bytes", blob: "u1.b" });
    throw new Error("the change failed");
  }));
  assert.deepEqual(freed, []);
  assert.equal(blobOf("u1", await repository.content("default", "u1")), "u1.a");
  // One that commits frees what the row named before, after it commits, nested transactions included.
  await repository.atomically((store) => store.atomically((inner) => inner.putContent("default", "u1", { kind: "bytes", blob: "u1.b" })));
  assert.deepEqual(freed, ["u1.a"]);
  assert.deepEqual(await keys(blobs), ["u1.b"]);
  // A snapshot replacing the bytes, then deleting for good: content from before N1 is under the file's id.
  await repository.put("default", "ada", entry("old"));
  await put(blobs, "old", "kept since before");
  await repository.putContent("default", "old", { kind: "bytes" });
  await repository.putContent("default", "u1", { kind: "snapshot", body: "{}" });
  await repository.atomically((store) => store.remove("default", ["old"]));
  assert.deepEqual(freed, ["u1.a", "u1.b", "old"]);
  assert.deepEqual(await keys(blobs), []);
});

test("the sweep takes bytes nothing names once they are a day old, and never those a file names", async () => {
  const blobs = memoryBlobStores().area("blobs");
  const repository = memoryFiles();
  await repository.put("default", "ada", entry("u1"));
  await repository.put("default", "ada", entry("legacy"));
  await put(blobs, "u1.named", "named");
  await put(blobs, "u1.orphan", "left by a process that ended");
  await put(blobs, "legacy", "named by having no key");
  await put(blobs, "gone", "a file deleted while its bytes could not be removed");
  await repository.putContent("default", "u1", { kind: "bytes", blob: "u1.named" });
  await repository.putContent("default", "legacy", { kind: "bytes" });
  const pending = await blobs.begin("u1.uploading");
  await pending.write([Buffer.from("half")]);

  // Within the day, nothing goes: a change may still be about to name it.
  assert.deepEqual(await sweepBlobs({ repository, blobs, now: Date.now() }), { removed: 0, abandoned: 0 });
  const later = Date.now() + 25 * 60 * 60 * 1000;
  assert.deepEqual(await sweepBlobs({ repository, blobs, now: later, pendingBefore: later - 7 * 24 * 60 * 60 * 1000 }), { removed: 2, abandoned: 0 });
  assert.deepEqual(await keys(blobs), ["legacy", "u1.named"]);
  // An upload given up on goes once it is a week old.
  assert.deepEqual(await sweepBlobs({ repository, blobs, now: later, pendingBefore: later }), { removed: 0, abandoned: 1 });
});

test("a range is read as RFC 9110 says", () => {
  assert.equal(byteRange(undefined, 100), undefined);
  assert.equal(byteRange("bytes=0-9", undefined), undefined);
  assert.deepEqual(byteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(byteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(byteRange("bytes=50-500", 100), { start: 50, end: 99 });
  assert.equal(byteRange("bytes=100-", 100), "unsatisfiable");
  assert.equal(byteRange("bytes=0-1,4-5", 100), undefined);
});
