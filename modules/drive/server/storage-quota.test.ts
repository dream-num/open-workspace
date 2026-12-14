import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryFiles } from "./memory.ts";
import { driveStorageContributor } from "./storage-quota.ts";

test("BP26: pooled usage attributes each file once and follows Trash and moves on the next measurement", async () => {
  const store = memoryFiles();
  const team = { id: "team", kind: "project" as const, name: "Team", parentId: null, createdAt: 1, modifiedAt: 1 };
  const folder = { ...team, id: "folder", parentId: "team", kind: "folder" as const };
  const report = { ...team, id: "report", parentId: "folder", kind: "sheet" as const, size: 20 };
  await store.put("w", "a", team);
  await store.put("w", "a", { ...folder, trashedAt: 2 });
  await store.put("w", "b", report);
  await store.put("w", "a", { ...report, id: "private", parentId: null, size: 11 });
  await store.put("other", "b", { ...report, id: "outside", parentId: null });
  const drive = driveStorageContributor(store);
  const initial = await drive.measure("w", []);
  assert.equal(initial.totalBytes, 31);
  assert.deepEqual(initial.byUser, { a: 11 });
  assert.equal(initial.byDrive?.team.bytes, 20);
  assert.equal(initial.byDrive?.team.trashedBytes, 20);
  assert.equal(initial.cleanup?.trashedCount, 1);
  await store.put("w", "a", { ...folder, parentId: null });
  const moved = await drive.measure("w", []);
  assert.deepEqual(moved.byUser, { a: 11, b: 20 });
  assert.equal(moved.cleanup?.trashedCount, 0);
});

test("BP26: quota checks do not visit the entire directory for every file", async () => {
  const store = memoryFiles();
  let visits = 0;
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    get id() { visits++; return String(i); },
    owner: "a", kind: "site" as const, parentId: null, name: "Report", size: 1, createdAt: 1, modifiedAt: 1,
  }));
  const drive = driveStorageContributor({ ...store, catalog: async () => rows });
  assert.equal((await drive.measure("w", [])).totalBytes, rows.length);
  // Count catalog accesses rather than comparing noisy wall-clock timings.
  assert(visits < rows.length * 32);
});
