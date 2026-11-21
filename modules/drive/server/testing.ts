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
  // Two organizations every store knows: the database's first one, and one the test made.
  const [one, two] = ["default", "other"];

  test(`${name}: an entry is its owner's, in its organization`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    await store.put(one, "grace", entry("g1"));
    assert.deepEqual((await store.list(one, "ada")).map((file) => file.id), ["a1"]);
    assert.deepEqual((await store.list(one, "nobody")), []);
    assert.deepEqual((await store.list(two, "ada")), [], "the same person in another organization has none of them");
  });

  test(`${name}: an entry is replaced by its id, and only by its owner in its organization`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1", { starred: true, size: 5 }));
    await store.put(one, "ada", entry("a1", { name: "Renamed" }));
    const [file] = await store.list(one, "ada");
    assert.equal(file.name, "Renamed");
    // A field left out is absent, as the page keeps it.
    assert.equal(file.starred, undefined);
    assert.equal(file.size, undefined);
    await store.put(one, "grace", entry("a1", { name: "Taken over" }));
    await store.put(two, "ada", entry("a1", { name: "Taken across" }));
    assert.equal((await store.list(one, "ada"))[0].name, "Renamed");
    assert.deepEqual(await store.list(one, "grace"), []);
    assert.deepEqual(await store.list(two, "ada"), []);
  });

  test(`${name}: an id names one file in the whole deployment`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1"));
    await store.put(two, "grace", entry("g1"));
    assert.deepEqual((await store.taken(["a1", "g1", "free"])).sort(), ["a1", "g1"]);
  });

  test(`${name}: content is kept by id, goes with its entry, and stays in its organization`, async () => {
    const store = await make();
    await store.put(one, "ada", entry("a1", { kind: "sheet" }));
    assert.equal(await store.content(one, "a1"), undefined);
    await store.putContent(one, "a1", { kind: "snapshot", body: '{"id":"a1"}' });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "snapshot", body: '{"id":"a1"}' });
    assert.equal(await store.content(two, "a1"), undefined, "another organization does not read it");
    await store.putContent(two, "a1", { kind: "snapshot", body: '{"forged":true}' });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "snapshot", body: '{"id":"a1"}' }, "nor write it");
    await store.putContent(one, "a1", { kind: "bytes", mediaType: "text/csv" });
    assert.deepEqual(plain(await store.content(one, "a1")), { kind: "bytes", mediaType: "text/csv" });
    await store.remove(one, "grace", ["a1"]);
    await store.remove(two, "ada", ["a1"]);
    assert.equal((await store.list(one, "ada")).length, 1, "someone else's entry is not removed, nor another organization's");
    await store.remove(one, "ada", ["a1"]);
    assert.deepEqual(await store.list(one, "ada"), []);
    assert.equal(await store.content(one, "a1"), undefined);
  });

  test(`${name}: a change made atomically is kept whole or not at all`, async () => {
    const store = await make();
    await store.atomically(async (inside) => {
      await inside.put(one, "ada", entry("kept"));
      await inside.putContent(one, "kept", { kind: "snapshot", body: "{}" });
    });
    await assert.rejects(store.atomically(async (inside) => {
      await inside.put(one, "ada", entry("dropped"));
      await inside.putContent(one, "kept", { kind: "snapshot", body: '{"changed":true}' });
      throw new Error("changed my mind");
    }), /changed my mind/);
    assert.deepEqual((await store.list(one, "ada")).map((file) => file.id), ["kept"]);
    assert.equal((await store.content(one, "kept"))?.body, "{}");
  });
}
