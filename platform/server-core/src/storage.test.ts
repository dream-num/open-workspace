import { memoryBlobStores } from "./storage.memory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { blobStorageContract } from "./storage.testing.ts";

blobStorageContract("memory", async () => ({ stores: memoryBlobStores() }));

test("a reader cannot mutate committed bytes", async () => {
  const stores = memoryBlobStores();
  assert.throws(() => stores.area("../invalid"));
  const blobs = stores.area("files");
  const pending = await blobs.begin("file");
  await pending.write([Buffer.from("first")]);
  await pending.commit();
  for await (const chunk of await blobs.read("file")) chunk.fill(0);
  const again = await blobs.read("file");
  assert.equal((await again.toArray()).join(""), "first");
});
