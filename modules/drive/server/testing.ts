import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { FilesRepository } from "./repository.ts";

/*
 * What every store of the file catalog must do, as tests. Each implementation runs them: the database layer's
 * (platform/database) and the one in memory (memory.ts). A new store, such as PostgreSQL's, runs them too.
 */

// What a caller receives, as JSON: a field that is undefined is absent, however the store keeps it.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const entry = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile =>
  ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 2, ...more });

export function filesRepositoryContract(name: string, make: () => FilesRepository | Promise<FilesRepository>) {
  test(`${name}: an entry is its owner's`, async () => {
    const store = await make();
    await store.put("ada", entry("a1"));
    await store.put("grace", entry("g1"));
    assert.deepEqual((await store.list("ada")).map((file) => file.id), ["a1"]);
    assert.deepEqual((await store.list("nobody")), []);
  });

  test(`${name}: an entry is replaced by its id, and only by its owner`, async () => {
    const store = await make();
    await store.put("ada", entry("a1", { starred: true, size: 5 }));
    await store.put("ada", entry("a1", { name: "Renamed" }));
    const [file] = await store.list("ada");
    assert.equal(file.name, "Renamed");
    // A field left out is absent, as the page keeps it.
    assert.equal(file.starred, undefined);
    assert.equal(file.size, undefined);
    await store.put("grace", entry("a1", { name: "Taken over" }));
    assert.equal((await store.list("ada"))[0].name, "Renamed");
    assert.deepEqual(await store.list("grace"), []);
  });

  test(`${name}: an id names one file in the whole workspace`, async () => {
    const store = await make();
    await store.put("ada", entry("a1"));
    await store.put("grace", entry("g1"));
    assert.deepEqual((await store.taken(["a1", "g1", "free"])).sort(), ["a1", "g1"]);
  });

  test(`${name}: content is kept by id, and goes with its entry`, async () => {
    const store = await make();
    await store.put("ada", entry("a1", { kind: "sheet" }));
    assert.equal(await store.content("a1"), undefined);
    await store.putContent("a1", { kind: "snapshot", body: '{"id":"a1"}' });
    assert.deepEqual(plain(await store.content("a1")), { kind: "snapshot", body: '{"id":"a1"}' });
    await store.putContent("a1", { kind: "bytes", mediaType: "text/csv" });
    assert.deepEqual(plain(await store.content("a1")), { kind: "bytes", mediaType: "text/csv" });
    await store.remove("grace", ["a1"]);
    assert.equal((await store.list("ada")).length, 1, "someone else's entry is not removed");
    await store.remove("ada", ["a1"]);
    assert.deepEqual(await store.list("ada"), []);
    assert.equal(await store.content("a1"), undefined);
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make();
    await store.atomically(async (inside) => {
      await inside.put("ada", entry("kept"));
      await inside.putContent("kept", { kind: "snapshot", body: "{}" });
    });
    await assert.rejects(store.atomically(async (inside) => {
      await inside.put("ada", entry("dropped"));
      await inside.putContent("kept", { kind: "snapshot", body: '{"changed":true}' });
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.deepEqual((await store.list("ada")).map((file) => file.id), ["kept"]);
    assert.equal((await store.content("kept"))?.body, "{}");
  });
}
