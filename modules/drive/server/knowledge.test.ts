import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import { filesAccess } from "./access.ts";
import { drivePassages } from "./knowledge.ts";
import { memoryFiles } from "./memory.ts";

const context = (id: string, workspace = "studio"): ExecutionContext => ({
  workspace, actor: { id, name: id, kind: "person" }, role: "admin", channel: "http", requestId: "read", scopes: ["read"],
});
test("Drive rechecks live ownership, source namespace, ancestors, trash and current revision", async () => {
  const store = memoryFiles();
  const source = drivePassages(store, filesAccess(store, undefined), { register() {}, registerQuery() {}, registerProjection() {}, project() { return []; } });
  const folder: WorkspaceFile = { id: "root", name: "Offers", parentId: null, kind: "folder", createdAt: 1, modifiedAt: 1 };
  const file: WorkspaceFile = { ...folder, id: "doc", name: "Acme", parentId: "root", kind: "doc" };
  await store.put("studio", "ada", folder);
  await store.put("studio", "ada", file);
  const ref = fileRef("studio", "doc");
  const snapshot = await source.read(ref);
  assert.deepEqual(snapshot?.places, [fileRef("studio", "root")]);
  assert.equal(snapshot?.passages[0].text, "Acme");
  assert.deepEqual(await source.readableRevisions(context("ada"), [ref, { ...ref, source: { connection: "other", id: "x" } }]), [snapshot?.revision, undefined]);
  assert.deepEqual(await source.readableRevisions(context("bob"), [ref]), [undefined]);
  assert.deepEqual(await source.readableRevisions(context("ada", "other"), [ref]), [undefined]);
  await store.put("studio", "ada", { ...file, name: "New name" });
  const [renamed] = await source.readableRevisions(context("ada"), [ref]);
  assert.ok(renamed && renamed !== snapshot?.revision);
  await store.put("studio", "ada", { ...folder, trashedAt: 10 });
  assert.equal(await source.read(ref), undefined);
  assert.deepEqual(await source.readableRevisions(context("ada"), [ref]), [undefined]);
});
