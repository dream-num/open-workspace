import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { authorization } from "@open-workspace/authorization-server";
import { memoryAccess } from "@open-workspace/authorization-server/memory";
import { ACCESS_REPOSITORY } from "@open-workspace/authorization-server/repository";
import { WorkspaceError } from "@open-workspace/core/errors";
import { files } from "@open-workspace/drive-server";
import { memoryFiles } from "@open-workspace/drive-server/memory";
import { FILES_REPOSITORY } from "@open-workspace/drive-server/repository";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createContext } from "@open-workspace/server-core/module";

/*
 * Drive with the authorization service beside it, as the server puts them together (W5): who sees which file
 * and may do what to it is asked on every call, and follows each grant as it is given and taken away.
 */

async function sharing(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-sharing-"));
  const app = fastify();
  const modules = [authorization, files];
  const configuration = await memoryConfiguration(modules.flatMap((module) => module.manifest.configuration ?? []));
  const bindings = new Bindings().bind(FILES_REPOSITORY, memoryFiles()).bind(ACCESS_REPOSITORY, memoryAccess()).bind(CONFIGURATION, configuration).bind(BLOB_STORAGE, memoryBlobStores());
  const host = await startModules(modules, bindings,
    createContext(readConfig({ WORKSPACE_DATA: data }), app, () => localIdentity(async () => ({ id: "default", name: "Test", role: "owner" }))));
  context.after(async () => {
    await host.close();
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const registry = createRegistry({ checkOutputs: true });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));
  return registry;
}
// Sharing is the page's, over HTTP: it is not offered to programs.
const as = (id: string) => contextFor({ user: { id, name: id }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role: "member" } }, "http");
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("it was not refused");
};

test("a file is shared with whom its manager says, and what each may do is checked every time (AT-05, AT-06)", async (context) => {
  const registry = await sharing(context);
  const ada = () => as("ada");
  const grace = () => as("grace");
  const plans = await registry.execute("drive.folder.create", { name: "Plans" }, ada()) as { id: string };
  const budget = await registry.execute("drive.folder.create", { name: "Budget", folder: plans.id }, ada()) as { id: string };
  const diary = await registry.execute("drive.folder.create", { name: "Diary", folder: plans.id }, ada()) as { id: string };
  assert.deepEqual(await registry.execute("drive.file.list", {}, grace()), []);
  assert.deepEqual(await refusal(registry.execute("drive.file.update", { id: budget.id, name: "Mine now" }, grace())),
    { code: "not_found", message: "There is no such file, or it has not been shared with you." });

  // Shared on its own as a viewer: Grace sees it at the top of what she has, and not the folder it is in or what is next to it.
  await registry.execute("drive.access.grant", { id: budget.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada());
  const seen = await registry.execute("drive.file.list", {}, grace()) as { id: string; parentId: string | null; mine: boolean; role: string }[];
  assert.deepEqual(seen.map(({ id, parentId, mine, role }) => ({ id, parentId, mine, role })), [{ id: budget.id, parentId: null, mine: false, role: "viewer" }]);
  assert.equal((await refusal(registry.execute("drive.file.update", { id: budget.id, name: "Mine now" }, grace()))).code, "forbidden");
  assert.equal((await refusal(registry.execute("drive.file.update", { id: diary.id, name: "Read" }, grace()))).code, "not_found");
  // Her own star is hers: a viewer may star, and Ada's view is unchanged.
  assert.equal((await registry.execute("drive.file.update", { id: budget.id, starred: true }, grace()) as { starred?: boolean }).starred, true);
  assert.equal((await registry.execute("drive.file.list", {}, ada()) as { id: string; starred?: boolean }[]).find((file) => file.id === budget.id)?.starred, undefined);

  // An editor of the folder renames what is in it; the grant goes with the folder's contents, and its removal too.
  await registry.execute("drive.access.grant", { id: plans.id, subject: { kind: "user", id: "grace" }, role: "editor" }, ada());
  assert.equal((await registry.execute("drive.file.update", { id: diary.id, name: "Notes" }, grace()) as { name: string }).name, "Notes");
  assert.equal((await registry.execute("drive.file.list", {}, grace()) as unknown[]).length, 3);
  // Moving and trashing stay with managers.
  assert.equal((await refusal(registry.execute("drive.file.trash", { id: diary.id }, grace()))).code, "forbidden");
  const why = await registry.execute("drive.access.explain", { id: diary.id }, grace()) as { role: string; actions: Record<string, { allowed: boolean }> };
  assert.equal(why.role, "editor");
  assert.equal(why.actions.trash.allowed, false);
  await registry.execute("drive.access.revoke", { id: plans.id, subject: { kind: "user", id: "grace" } }, ada());
  assert.deepEqual((await registry.execute("drive.file.list", {}, grace()) as { id: string }[]).map((file) => file.id), [budget.id]);
  assert.equal((await refusal(registry.execute("drive.file.read", { id: diary.id }, grace()))).code, "not_found");
});
