import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { filesAccess } from "./access.ts";
import { documentsOf } from "./documents.ts";
import { memoryFiles } from "./memory.ts";
import { fileWriter } from "./projects.ts";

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
