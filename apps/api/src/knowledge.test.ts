import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": knowledge indexes saved Office passages and rechecks every result before HTTP and MCP disclosure", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { database, capability, mcp, person, organization } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  await organization("other", "Other company");
  const outside = await person("other-owner", "owner", "other");
  const call = async (id: string, input: object, actor = ada) => {
    const r = await capability(id, input, actor);
    assert.equal(r.status, 200, id + ": " + JSON.stringify(r.body));
    return r.body;
  };
  const page = (input: object, actor = ada) => call("knowledge.search", input, actor) as Promise<KnowledgeSearchPage>;
  const search = (query: string, actor = ada) => page({ query }, actor);
  const until = async (query: string, predicate: (r: KnowledgeSearchPage) => boolean) => {
    const end = Date.now() + 30_000;
    let result = await search(query);
    while (!predicate(result) && Date.now() < end) { await wait(75); result = await search(query); }
    assert.ok(predicate(result), query + " " + JSON.stringify(result));
    return result;
  };
  // An installation over an older database must discover a file that emitted no event to this module.
  await database.files.put("default", "ada", { id: "old", kind: "folder", name: "ArchiveBackfill", parentId: null, createdAt: 1, modifiedAt: 1 });
  assert.equal((await until("ArchiveBackfill", r => r.passages.length === 1)).passages[0].resource.id, "old");
  const doc = await call("office.document.create", { kind: "doc", name: "Contracts", text: "AcmeRenewal 契約更新\n\nAcmeRenewal 合同条款" });
  const hits = await until("AcmeRenewal", r => r.passages.length >= 2);
  assert.ok(hits.passages.every(p => p.resource.id === doc.id && p.anchor.kind === "paragraph"));
  for (const query of ["更新", "合同"]) assert.ok((await search(query)).passages.some(p => p.resource.id === doc.id), query);
  assert.deepEqual(await search("AcmeRenewal", outside), { passages: [] });
  assert.deepEqual(await search("AcmeRenewal", grace), { passages: [] });

  const grant = { id: doc.id, subject: { kind: "user", id: "grace" } };
  await call("drive.access.grant", { ...grant, role: "viewer" });
  const first = await page({ query: "AcmeRenewal", limit: 1 }, grace);
  assert.ok(first.nextCursor);
  const next = await page({ query: "AcmeRenewal", limit: 1, cursor: first.nextCursor }, grace);
  assert.notEqual(next.passages[0].id, first.passages[0].id);
  const found = first.passages[0];
  const restored = await call("knowledge.passage.get", { id: found.id }, grace);
  assert.deepEqual(restored, found);
  const rpc = async (headers: Headers) => (await mcp("tools/call", { name: "knowledge_passage_get", arguments: { id: found.id } }, headers)).body.result;
  assert.equal(JSON.parse((await rpc(grace)).content[0].text).id, found.id);

  await call("drive.access.revoke", grant);
  assert.equal((await capability("knowledge.passage.get", { id: found.id }, grace)).status, 404);
  assert.equal((await rpc(grace)).isError, true);
  assert.deepEqual(await page({ query: "AcmeRenewal", cursor: first.nextCursor }, grace), { passages: [] });
  assert.equal((await capability("knowledge.search", { query: "AcmeRenewal", cursor: first.nextCursor }, outside)).status, 400);

  await call("drive.file.trash", { id: doc.id });
  assert.deepEqual(await search("AcmeRenewal"), { passages: [] });
  assert.equal((await capability("knowledge.passage.get", { id: found.id }, ada)).status, 404);
  const end = Date.now() + 15_000;
  while (await database.knowledge.passage("default", found.id) && Date.now() < end) await wait(75);
  assert.equal(await database.knowledge.passage("default", found.id), undefined);
});
