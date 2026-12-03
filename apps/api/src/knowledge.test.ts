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

  await t.test("a scoped candidate page follows live shared-drive membership and its entire folder path", async () => {
    const drive = await call("drive.drive.create", { name: "Policy" });
    const parent = await call("drive.folder.create", { name: "Nested", folder: drive.id });
    const child = await call("drive.folder.create", { name: "Scopedhandbook", folder: parent.id });
    const indexed = (await until("Scopedhandbook", r => r.passages.some(p => p.resource.id === child.id))).passages[0];
    const catalog = await database.files.catalog("default", [child.id, child.id, "absent"]);
    assert.deepEqual(catalog.map(file => file.id).sort(), [drive.id, parent.id, child.id].sort());
    assert.deepEqual(await database.files.catalog("other", [child.id]), []);
    assert.deepEqual(await database.files.catalog("default", []), []);
    assert.deepEqual(await search("Scopedhandbook", grace), { passages: [] });
    const member = { id: drive.id, userId: "grace" };
    await call("drive.drive.member.add", { ...member, role: "viewer" });
    assert.equal((await call("knowledge.passage.get", { id: indexed.id }, grace)).resource.id, child.id);
    await call("drive.drive.member.remove", member);
    assert.equal((await capability("knowledge.passage.get", { id: indexed.id }, grace)).status, 404);
    await call("drive.file.trash", { id: parent.id });
    assert.deepEqual(await search("Scopedhandbook"), { passages: [] });
  });

  await t.test("a scoped catalog terminates at cycles, missing parents and workspace boundaries", async () => {
    const file = (id: string, parentId: string | null) => ({ id, parentId, kind: "folder", name: id, createdAt: 1, modifiedAt: 1 });
    await database.files.put("other", "other-owner", file("foreign-parent", null));
    await database.files.put("default", "ada", file("cyclic-a", "cyclic-b"));
    await database.files.put("default", "ada", file("cyclic-b", "cyclic-a"));
    await database.files.put("default", "ada", file("orphan", "missing"));
    await database.files.put("default", "ada", file("local-child", "foreign-parent"));
    const related = await database.files.catalog("default", ["cyclic-b", "orphan", "local-child", "foreign-parent"]);
    assert.deepEqual(related.map(entry => entry.id).sort(), ["cyclic-a", "cyclic-b", "local-child", "orphan"]);
  });

  await t.test("a reader reaches the one allowed paragraph behind a full page of higher-ranked private matches", async () => {
    const term = "NarrowingReview";
    const privateDoc = await call("office.document.create", { kind: "doc", name: "Internal minutes",
      text: Array.from({ length: 64 }, (_, i) => [term, term, term, i].join(" ")).join("\n\n") });
    const shared = await call("office.document.create", { kind: "doc", name: "Public note", text: term }, grace);
    const end = Date.now() + 25_000;
    let result;
    do {
      result = await page({ query: term, ranking: "keyword", limit: 1 }, grace);
      if (result.passages[0]?.resource.id === shared.id && (await database.knowledge.search({ workspace: "default", words: [term.toLowerCase()], limit: 4 }))
        .every(hit => hit.passage.resource.id === privateDoc.id)) break;
      assert.ok(Date.now() < end);
      await wait(50);
    } while (true);
    assert.equal(result.nextCursor, undefined);
    const grant = { id: privateDoc.id, subject: { kind: "user", id: "grace" } };
    await call("drive.access.grant", { ...grant, role: "viewer" });
    const allowed = await page({ query: term, ranking: "keyword", limit: 1 }, grace);
    assert.equal(allowed.passages[0].resource.id, privateDoc.id);
    assert.ok(allowed.nextCursor);
    await call("drive.access.revoke", grant);
    assert.deepEqual(await page({ query: term, ranking: "keyword", limit: 1, cursor: allowed.nextCursor }, grace), result);
  });
});
