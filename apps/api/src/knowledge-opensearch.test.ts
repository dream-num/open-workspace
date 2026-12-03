import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { searchCluster } from "./testing-opensearch.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": the optional OpenSearch service ranks current authorized workspace passages and recovers from an outage", async t => {
  const stub = await searchCluster(); t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let settings!: ConfigurationService;
  const fixture: ServerModule = { manifest: { id: "searchfixture", platform: PLATFORM_API, version: "1.0.0", requires: [CONFIGURATION] },
    start(_host, services) { settings = services.get(CONFIGURATION); return {}; } };
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,office,exchange,knowledge,searchfixture",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await site.person("ada", "owner"), reader = await site.person("bob", "member"), colleague = await site.person("carol", "admin");
  await site.database.accounts.addAdministrator("ada@example.com", Date.now()); await site.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, who = owner) => {
    const out = await site.capability(id, input, who); assert.equal(out.status, 200, id + " " + JSON.stringify(out.body)); return out.body;
  };
  const configure = (key: string, value: string | boolean | undefined, expectedVersion = 0) => ok("admin.setting.change", { key: "knowledge." + key, value, expectedVersion });
  const search = async (who = reader) => (await ok("knowledge.search", { query: "Jasperite", type: "drive.file" }, who)).passages as { id: string; text: string; resource: { id: string } }[];
  const shared = await ok("office.document.create", { name: "Shipment notice", kind: "doc", text: "Jasperite ships Thursday." });
  const privateFile = await ok("office.document.create", { name: "Private notice", kind: "doc", text: "Jasperite confidential rates." });
  await ok("drive.access.grant", { id: shared.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  await t.waitFor(async () => assert.ok((await search()).some(p => p.resource.id === shared.id)), { timeout: 15000 });
  assert.equal(stub.received.length, 0);
  assert.deepEqual(await ok("knowledge.searchbackend.test", {}), { ok: false, state: "not_configured" });
  assert.equal((await site.capability("knowledge.searchbackend.test", {}, colleague)).status, 403);
  const wrong = await site.capability("admin.setting.change", { key: "knowledge.openSearchUrl", value: stub.url, expectedVersion: 0 }, colleague);
  assert.equal(wrong.status, 403);
  await configure("openSearchUrl", stub.url);
  await configure("openSearchCredential", "fixture-search-key");
  assert.deepEqual(await ok("knowledge.searchbackend.test", {}), { ok: true, state: "ready" });
  const probe = (await site.mcp("tools/call", { name: "knowledge_searchbackend_test", arguments: {} }, owner)).body.result;
  assert.notEqual(probe.isError, true); assert.deepEqual(JSON.parse(probe.content[0].text), { ok: true, state: "ready" });
  assert.equal(stub.docs.size, 0);
  assert.equal((await site.capability("admin.setting.change", { key: "knowledge.openSearchUrl", value: stub.url + "/replacement", expectedVersion: 1 }, owner)).status, 409);
  await configure("openSearchEnabled", true);
  const status = () => ok("knowledge.searchbackend.status", {});
  await t.waitFor(async () => { assert.ok((await status()).current); assert.ok(stub.docs.size >= 4); }, { timeout: 20000 });
  const before = stub.received.filter(request => request.path.endsWith("/_search")).length;
  const asked = (await site.mcp("tools/call", { name: "knowledge_search", arguments: { query: "Jasperite", type: "drive.file" } }, reader)).body.result;
  assert.notEqual(asked.isError, true); assert.deepEqual(JSON.parse(asked.content[0].text).passages.map((p: { text: string }) => p.text), ["Jasperite ships Thursday."]);
  assert.ok(stub.received.filter(request => request.path.endsWith("/_search")).length > before, "the actual external ranker served the request");
  assert.ok((await search(owner)).some(p => p.resource.id === privateFile.id));
  assert.doesNotMatch(JSON.stringify(stub.received), /Jasperite|confidential rates|ships Thursday|Shipment notice/i);
  const gate = stub.hold("rank"), pending = search();
  try {
    await gate.started;
    await ok("drive.access.revoke", { id: shared.id, subject: { kind: "user", id: "bob" } });
  } finally { gate.release(); }
  assert.deepEqual(await pending, [], "revocation while the external search request is in flight still takes effect");
  assert.deepEqual(await search(), []);
  stub.online(false);
  const query = { query: "Jasperite", type: "drive.file", limit: 1 };
  const first = await ok("knowledge.search", query);
  assert.ok(first.nextCursor, "an offline replica falls back to the authorized database");
  const next = await ok("knowledge.search", { ...query, cursor: first.nextCursor });
  assert.deepEqual(new Set([first.passages[0].resource.id, next.passages[0].resource.id]), new Set([privateFile.id, shared.id]));
  await ok("drive.file.update", { id: shared.id, name: "Jasperite schedule" });
  await t.waitFor(async () => assert.ok((await search(owner)).some(p => p.text === "Jasperite schedule")), { timeout: 15000 });
  await t.waitFor(async () => assert.equal((await status()).current, false), { timeout: 10000 });
  stub.online(true);
  await t.waitFor(async () => assert.ok((await status()).current, "the worker catches up without another edit or an administrator"), { timeout: 20000 });
  const privateAnswer = (await search(owner)).find(p => p.resource.id === privateFile.id)!;
  assert.ok(stub.docs.has(privateAnswer.id));
  await ok("drive.file.trash", { id: privateFile.id });
  assert.ok(!(await search(owner)).some(p => p.resource.id === privateFile.id), "a removed source is unreadable before the replica catches up");
  await t.waitFor(() => assert.ok(!stub.docs.has(privateAnswer.id)), { timeout: 15000 });
  const at = await ok("region.assignment.get", {});
  await ok("admin.setting.change", { key: "region.processRegions", value: [at.region.id], expectedVersion: 0 });
  const blockedAt = stub.received.length;
  assert.deepEqual(await ok("knowledge.searchbackend.test", {}), { ok: false, state: "unavailable" });
  assert.ok((await search(owner)).some(p => p.text === "Jasperite schedule"));
  assert.equal(stub.received.length, blockedAt, "restricting residency without a known cluster region blocks all network requests");
  await configure("openSearchRegion", at.region.id);
  await t.waitFor(async () => assert.ok((await status()).current), { timeout: 15000 });
  assert.deepEqual(await ok("knowledge.searchbackend.test", {}), { ok: true, state: "ready" });
  const count = stub.received.length;
  await configure("openSearchEnabled", false, 1);
  assert.ok((await search(owner)).some(p => p.text === "Jasperite schedule"));
  assert.equal(stub.received.length, count);

  const replacement = await searchCluster("second-fixture-key"); t.after(() => replacement.close());
  let snapped!: () => void, resume!: () => void;
  const decrypting = new Promise<void>(resolve => { snapped = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  const secret = settings.secret.bind(settings);
  const barrier = t.mock.method(settings, "secret", async (...args: Parameters<typeof secret>) => {
    if (args[0] === "knowledge.openSearchCredential") { snapped(); await released; }
    return secret(...args);
  });
  const pendingTest = ok("knowledge.searchbackend.test", {});
  try {
    await decrypting;
    await configure("openSearchCredential", undefined, 1);
    await configure("openSearchUrl", replacement.url, 1);
    await configure("openSearchCredential", "second-fixture-key", 2);
  } finally { resume(); }
  assert.deepEqual(await pendingTest, { ok: false, state: "unavailable" });
  barrier.mock.restore();
  assert.equal(stub.received.length, count, "the new secret never reaches the previous cluster");
  assert.equal(replacement.received.length, 0);

  const handover = replacement.hold("root");
  const entered = ok("knowledge.searchbackend.test", {});
  try {
    await handover.started;
    await configure("openSearchCredential", undefined, 3);
    await configure("openSearchUrl", undefined, 2);
    await configure("openSearchUrl", replacement.url, 3);
    await configure("openSearchCredential", "second-fixture-key", 4);
  } finally { handover.release(); }
  assert.deepEqual(await entered, { ok: false, state: "unavailable" });
  assert.deepEqual(replacement.received.map(req => req.method), ["GET"], "a reset and restore cancels the old probe before index creation");
  assert.deepEqual(await ok("knowledge.searchbackend.test", {}), { ok: true, state: "ready" });
});
