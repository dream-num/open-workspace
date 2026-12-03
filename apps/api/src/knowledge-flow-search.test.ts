import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlowFunction } from "@open-workspace/automation-contracts";
import type { KnowledgePassage, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, bearer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an organization's published Flow searches the files its service account can read (KG4)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,automation,knowledge",
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await api.person("ada", "owner", "default", 180_000);
  const ok = async (id: string, args: object, who: Headers = admin) => {
    const answer = await api.capability(id, args, who);
    assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body));
    return answer.body;
  };
  const { account, credential } = await ok("identity.serviceaccount.create", { name: "Contract reader", responsible: "ada", purpose: "Find shared contract terms" });
  const login = await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret });
  assert.equal(login.status, 200);
  const service = bearer(login.body.access_token);
  const shared = await ok("office.document.create", { kind: "doc", name: "Shared contract", text: "Sequoia renewal is in March." });
  const privateFile = await ok("office.document.create", { kind: "doc", name: "Private notes", text: "Sequoia margin is private." });
  const grant = { id: shared.id, subject: { kind: "user", id: account.id } };
  await ok("drive.access.grant", { ...grant, role: "viewer" });
  const args = { query: "Sequoia", module: "drive", ranking: "keyword" };
  await t.waitFor(async () => {
    const page = await ok("knowledge.search", args) as KnowledgeSearchPage;
    assert.deepEqual(page.passages.map(p => p.resource.id).sort(), [shared.id, privateFile.id].sort());
  });

  const catalog = await ok("automation.function.list", {}) as FlowFunction[];
  const lookup = catalog.find(entry => entry.id === "knowledge.search");
  assert.equal(lookup?.name, "knowledge.search:1@default");
  const document = { dsl: "1.0.0", namespace: "default", name: "contract-lookup", version: "1.0.0" };
  const draft = await ok("automation.flow.create", { definition: { document, do: [{ lookup: { call: lookup.name, with: args } }] } });
  const publish = { id: draft.id, revision: draft.draftRevision, serviceAccount: account.id };
  const active = await ok("automation.flow.turnon", publish);
  assert.equal(active.enabledBy.id, account.id);
  async function run() {
    const { run: id } = await ok("automation.flow.run", { id: draft.id, mode: "live" });
    await t.waitFor(async () => assert.ok(["done", "failed"].includes((await ok("automation.run.get", { id })).state)));
    const result = await ok("automation.run.get", { id }, service);
    assert.equal(result.state, "done", JSON.stringify(result.error));
    assert.equal(result.actor.id, account.id);
    assert.equal((await ok("automation.run.get", { id })).answer, undefined);
    return (result.answer as KnowledgeSearchPage).passages;
  }
  const [citation, ...others] = await run();
  assert.deepEqual(others, []);
  assert.equal(citation.resource.id, shared.id);
  assert.equal(citation.anchor.kind, "paragraph");
  assert.equal(citation.text, "Sequoia renewal is in March.");
  const tool = await api.mcp("tools/call", { name: "knowledge_search", arguments: args }, service);
  assert.ok(!tool.body.result?.isError, JSON.stringify(tool.body));
  assert.deepEqual((JSON.parse(tool.body.result.content[0].text) as KnowledgeSearchPage).passages, [citation]);
  assert.deepEqual(await ok("knowledge.passage.get", { id: citation.id }, service) as KnowledgePassage, citation);
  await ok("drive.access.revoke", grant);
  assert.deepEqual(await run(), []);
  assert.equal((await api.capability("knowledge.passage.get", { id: citation.id }, service)).status, 404);

  const invalid = ["knowledge.other:1@default", "knowledge.search:0@default", "knowledge.search:1@other",
    "knowledge.search:2@default", "knowledge.thing.missing:1@default"];
  const broken = await ok("automation.flow.create", { definition: { document, do: invalid.map((call, i) => ({ ["bad" + i]: { call, with: args } })) } });
  const target = { id: broken.id, revision: broken.draftRevision };
  const { findings } = await ok("automation.flow.verify", target);
  assert.deepEqual(findings.filter((f: { severity: string }) => f.severity === "error").map((f: { code: string }) => f.code),
    ["function_name", "function_name", "function_name", "function_version", "function_missing"]);
  assert.equal((await api.capability("automation.flow.turnon", { ...target, serviceAccount: account.id }, admin)).status, 412);
});
