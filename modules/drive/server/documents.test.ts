import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { filesAccess } from "./access.ts";
import { documentsOf } from "./documents.ts";
import { memoryFiles } from "./memory.ts";
import { fileWriter } from "./projects.ts";
import type { FilesRepository } from "./repository.ts";

test("saving a sheet reads its ancestry in the transaction and refuses stale or trashed originals", async () => {
  const files = memoryFiles();
  const directory = { id: "folder", name: "Team", kind: "folder" as const, parentId: null, createdAt: 1, modifiedAt: 1 };
  await files.put("default", "ada", directory);
  await files.put("default", "ada", { ...directory, id: "report", parentId: "folder", kind: "sheet" });
  let writes = 0;
  const repository: FilesRepository = {
    ...files,
    atomically: change => files.atomically(store => change({
      ...store,
      async catalog(workspace, ids) {
        assert.deepEqual(ids, ["report"]);
        writes++;
        return store.catalog(workspace, ids);
      },
    })),
  };
  const documents = documentsOf(repository, async () => {}, filesAccess(repository, undefined), fileWriter(async () => true), {
    blobs: memoryBlobStores().area("blobs"), release: async () => {}, largest: async () => 1024,
  });
  const save = (base: number) => documents.save({ user: "ada", workspace: "default" }, "report", { snapshot: {}, preview: "New" }, base);
  const saved = await save(1);
  assert.equal(saved.preview, "New");
  assert.equal(writes, 1);
  await assert.rejects(save(1));
  await files.put("default", "ada", { ...directory, trashedAt: 2 });
  await assert.rejects(save(saved.savedAt!));
  assert.equal((await files.catalog("default", ["report"])).find(file => file.id === "report")?.savedAt, saved.savedAt);
});

test("a Site entry reads only its ancestry and retains the shared drive and inherited Trash state", async () => {
  const files = memoryFiles();
  await files.put("default", "ada", { id: "team", kind: "project", name: "Team", parentId: null, createdAt: 1, modifiedAt: 1 });
  await files.put("default", "ada", { id: "folder", kind: "folder", name: "Folder", parentId: "team", trashedAt: 2, createdAt: 1, modifiedAt: 2 });
  await files.put("default", "ada", { id: "site", kind: "site", name: "Home", parentId: "folder", createdAt: 1, modifiedAt: 1 });
  const repository = { ...files, async catalog(workspace: string, ids?: string[]) {
    assert.deepEqual(ids, ["site"]);
    return files.catalog(workspace, ids);
  } };
  const documents = documentsOf(repository, async () => {}, filesAccess(repository, undefined), fileWriter(async () => true), {
    blobs: memoryBlobStores().area("blobs"), release: async () => {}, largest: async () => 1024,
  });
  const entry = await documents.entry("default", "site");
  assert.equal(entry?.sharedDriveId, "team");
  assert.equal(entry?.accessOwner, "team");
  assert.equal(entry?.inTrash, true);
  assert.equal(await documents.inspectAccess!({ workspace: "default", user: "ada" }, "site"), undefined);
});

test("publication inherits grants from one catalog read while the draft obeys the current approval lock", async () => {
  const files = memoryFiles();
  await files.put("default", "ada", { id: "site", kind: "site", name: "Home", parentId: null, createdAt: 1, modifiedAt: 1 });
  let reads = 0;
  const repository = { ...files, async catalog(workspace: string, ids?: string[]) {
    reads++;
    assert.deepEqual(ids, ["site"]);
    return files.catalog(workspace, ids);
  } };
  const documents = documentsOf(repository, async () => {}, filesAccess(repository, undefined), fileWriter(async () => true), {
    blobs: memoryBlobStores().area("blobs"), release: async () => {}, largest: async () => 1024,
    approvals: {
      lockSummary: async (workspace, id) => await files.fileLock(workspace, id),
      assertUnlocked: async () => {}, onFileEditedInTransaction: async () => assert.fail("Unexpected edit."),
      syncAfterEditReset: async () => {}, onExternalEdit: async () => {},
    },
  });
  const inspect = (user: string) => documents.inspectAccess!({ workspace: "default", user }, "site");
  assert.equal((await inspect("ada"))?.canEdit, true);
  assert.equal(reads, 1);
  await files.putFileLock("default", { fileId: "site", locked: true });
  const locked = await inspect("ada");
  assert.equal(locked?.inherited?.canEdit, true);
  assert.equal(locked?.canEdit, false);
  assert.equal((await inspect("ben"))?.inherited, undefined);
  assert.equal(reads, 3);
});
