import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": Admin excludes one Drive folder or a whole module and rebuilds only allowed passages", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { database, person, organization, capability, mcp } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,knowledge",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await person("ada", "owner"), member = await person("grace", "member");
  await organization("elsewhere", "Elsewhere");
  const outside = await person("other", "owner", "elsewhere");
  const http = async (id: string, input: object, actor = owner) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body)); return answer.body;
  };
  const folder = (name: string, parent?: string) => http("drive.folder.create", { name, ...(parent ? { folder: parent } : {}) });
  const root = await folder("ConfidentialIndex"), child = await folder("InternalIndex", root.id), other = await folder("IndependentIndex");
  const file = await folder("DistinctContent", child.id);
  const search = (query: string) => http("knowledge.search", { query }) as Promise<KnowledgeSearchPage>;
  async function found(query: string) {
    const end = Date.now() + 25_000;
    for (;;) {
      const result = await search(query);
      if (result.passages.length) return result.passages[0];
      assert.ok(Date.now() < end, "Cannot find " + query); await wait(75);
    }
  }
  const source = { module: "drive" };
  const place = (id: string) => ({ ...source, place: { workspace: "default", type: "drive.file", id } });
  const get = (target: object) => http("admin.indexing.get", target);
  const change = (target: object, enabled: boolean, expectedVersion: number) =>
    http("admin.indexing.change", { ...target, enabled, expectedVersion, expectedWorkspace: "default" });
  const indexedModules = await http("admin.indexing.modules", {}) as { module: string; placeTypes: string[]; display?: { name: string; translations?: Record<string, string> } }[];
  assert.deepEqual(indexedModules.map(({ module, placeTypes, display }) => ({ module, placeTypes, name: display?.name, zhCN: display?.translations?.["zh-CN"] })), [
    { module: "drive", placeTypes: ["drive.file"], name: "Drive", zhCN: "云端硬盘" },
  ]);
  assert.deepEqual(await get(place(child.id)), { enabled: true, effective: true, version: 0 });
  assert.equal((await capability("admin.indexing.get", source, member)).status, 403);
  assert.equal((await capability("admin.indexing.get", place(root.id), outside)).status, 400);
  assert.equal((await capability("admin.indexing.get", place("missing"), owner)).status, 404);
  const edit = { ...place(root.id), enabled: false, expectedVersion: 0, expectedWorkspace: "default" };
  assert.equal((await capability("admin.indexing.change", edit, member)).status, 403);
  assert.equal((await capability("admin.indexing.change", { ...edit, expectedWorkspace: "elsewhere" }, owner)).status, 409);
  const indexed = await found("DistinctContent");
  assert.equal(indexed.resource.id, file.id);
  const off = await change(place(root.id), false, 0);
  assert.ok(off.version > 0); assert.equal(off.effective, false);
  assert.equal((await get(place(child.id))).effective, false);
  assert.equal(await database.knowledge.passage("default", indexed.id), undefined);
  assert.deepEqual(await search("DistinctContent"), { passages: [] });
  assert.equal((await found("IndependentIndex")).resource.id, other.id);
  assert.equal((await capability("admin.indexing.change", edit, owner)).status, 409);
  await folder("NewExcludedContent", child.id);
  assert.deepEqual(await search("NewExcludedContent"), { passages: [] });
  const whole = await change(source, false, 0);
  const restored = await change(place(root.id), true, off.version);
  assert.equal(restored.enabled, true); assert.equal(restored.effective, false);
  assert.deepEqual(await search("IndependentIndex"), { passages: [] });
  const enabled = await change(source, true, whole.version);
  assert.equal((await found("DistinctContent")).resource.id, file.id);
  await found("NewExcludedContent");
  assert.deepEqual(await get(source), { enabled: true, effective: true, version: enabled.version });
  const response = await mcp("tools/list", {}, member);
  assert.ok(!response.body.result.tools.some((tool: { name: string }) => tool.name === "admin_indexing_change"));
});
