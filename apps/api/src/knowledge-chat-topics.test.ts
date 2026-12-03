import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntityNeighbourhood, KnowledgeEntity } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": shared Chat topics keep their authors, quotations, history and extraction permissions", async t => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const key = "synthetic-shared-topics";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  let gate: (() => Promise<void>) | undefined;
  const stub = await startModelStub({ onChat: () => gate?.() });
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,models,files,drive,chat,knowledge",
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member"), grace = await app.person("grace", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (name: string, input: object, who = ada) => {
    const reply = await app.capability(name, input, who);
    assert.equal(reply.status, 200, name + " " + JSON.stringify(reply.body));
    return reply.body;
  };
  const { id: connection } = await ok("models.connection.create", { name: "Private knowledge model", preset: "openai-compatible", address: stub.url, key: stub.key, private: true });
  assert.equal((await ok("models.connection.test", { id: connection })).ok, true);
  const model = "gpt-4.1-mini";
  await ok("models.use.update", { use: "knowledge.extract", expectedVersion: 0, model: { connection, model }, fallbacks: [] });
  await ok("models.feature.enable", { feature: "knowledge.meetingFacts", expectedVersion: 0 });
  const space = await ok("chat.conversation.create", { kind: "space", name: "Materials", people: ["bob"] });
  const dm = await ok("chat.conversation.create", { kind: "direct", people: ["bob"] });
  const allow = (knowledgeTopics: boolean) => ok("chat.conversation.update", { conversation: space.id, settings: { knowledgeTopics } });
  const subject = "Jasperite";
  const original = await ok("chat.message.send", { conversation: space.id, text: "Our project Jasperite uses Moonstone for customer Peridot." }, bob);
  const hidden = await ok("chat.message.send", { conversation: dm.id, text: "Jasperite private competitor Topaz." }, bob);
  const setting = (value: boolean, expectedVersion: number) => ok("admin.setting.change", { key: "knowledge.extractChatTopics", value, expectedVersion });
  const asks = async () => (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; messages?: { content: string }[] }[])
    .filter(e => e.path === "/v1/chat/completions" && e.messages?.some(m => m.content.includes("Identify the subjects")));
  const search = async (type: string, who = bob) => (await ok("knowledge.entity.search", { type, query: subject }, who)).entities as KnowledgeEntity[];
  async function script(quote: string) {
    const observations = [{ point: 1, kind: "Project", quote, confidence: 0.93 }, { point: 1, kind: "Topic", quote: "Moonstone", confidence: 0.9 },
      { point: 1, kind: "Customer", quote: "Peridot", confidence: 0.85 }, { point: 1, kind: "Topic", quote: "Invented expert", confidence: 1 }];
    assert.ok((await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, responses: [{ text: JSON.stringify({ observations }) }] }) })).ok);
  }
  await setting(true, 0);
  await t.waitFor(async () => assert.equal((await ok("knowledge.search", { query: subject, module: "chat" }, bob)).passages.length, 2), { timeout: 15000 });
  assert.deepEqual(await asks(), [], "the organization alone cannot opt in a space or a DM");
  await script(subject);
  await allow(true);
  await t.waitFor(async () => assert.equal((await search("Project"))[0]?.name, subject), { timeout: 20000 });
  const [project] = await search("Project");
  const { entity, entities, relations }: EntityNeighbourhood = await ok("knowledge.entity.related", { id: project.id }, bob);
  assert.equal(entity.name, subject);
  assert.deepEqual(entities.map(e => [e.type, e.resource?.id]), [["Message", original.id]]);
  assert.deepEqual(relations.map(relation => [relation.type, relation.sources[0]?.origin, relation.sources[0]?.confidence, relation.sources[0]?.passage?.anchor]),
    [["about", "model", 0.93, { kind: "message", conversation: space.id }]]);
  assert.deepEqual((await search("Topic")).map(e => e.name), ["Moonstone"]);
  assert.deepEqual((await search("Customer")).map(e => e.name), ["Peridot"]);
  assert.deepEqual(await search("Project", grace), []);
  const mcp = (await app.mcp("tools/call", { name: "knowledge_entity_related", arguments: { id: project.id } }, bob)).body.result;
  assert.deepEqual(JSON.parse(mcp.content[0].text), { entity, entities, relations });
  assert.ok(!JSON.stringify(await asks()).includes(hidden.text));
  const colleagues = async (who = ada) => ok("knowledge.expertise.search", { query: subject }, who);
  assert.deepEqual(await colleagues(), { enabled: false, entries: [] });
  await ok("admin.setting.change", { key: "knowledge.expertise", value: true, expectedVersion: 0 });
  const listed = await colleagues();
  assert.deepEqual(listed.entries.map((e: { person: { id: string }; source: { resource: { id: string } } }) => [e.person.id, e.source.resource.id]), [["bob", original.id]]);
  const [contribution] = (await ok("knowledge.expertise.mine", {}, bob)).entries;
  assert.equal(contribution.relation, listed.entries[0].relation);
  assert.equal(contribution.hidden, false);
  const correction = { relation: contribution.relation, hidden: true };
  const invalid = await app.capability("knowledge.expertise.correct", correction, ada);
  assert.equal(invalid.status, 404, JSON.stringify(invalid.body));
  const corrected = (await app.mcp("tools/call", { name: "knowledge_expertise_correct", arguments: correction }, bob)).body.result;
  assert.deepEqual(JSON.parse(corrected.content[0].text), { hidden: true });
  await ok("knowledge.expertise.correct", correction, bob);
  assert.deepEqual((await colleagues()).entries, []);
  assert.equal((await ok("knowledge.expertise.mine", {}, bob)).entries[0].hidden, true);
  assert.equal((await ok("chat.message.get", { conversation: space.id, message: original.id })).text, original.text);
  await ok("knowledge.expertise.correct", { ...correction, hidden: false }, bob);
  assert.equal((await colleagues()).entries[0].person.id, "bob");
  assert.deepEqual((await colleagues(grace)).entries, []);
  assert.deepEqual((await ok("knowledge.expertise.search", { query: "Topaz" })).entries, []);
  await ok("admin.setting.change", { key: "knowledge.expertise", value: false, expectedVersion: 1 });
  assert.deepEqual(await colleagues(), { enabled: false, entries: [] });
  await ok("chat.member.add", { conversation: space.id, people: ["grace"], history: { mode: "none" } });
  assert.deepEqual(await search("Project", grace), []);
  async function withdrawn() {
    await t.waitFor(async () => assert.ok((await ok("knowledge.search", { query: subject, module: "chat" }, bob)).passages.some((p: { resource: { id: string }; revision: string }) =>
      p.resource.id === original.id && p.revision !== project.sources[0].passage?.revision)), { timeout: 15000 });
  }
  await allow(false);
  await withdrawn();
  assert.notEqual((await app.capability("knowledge.entity.get", { id: project.id }, bob)).status, 200);
  await script(subject);
  gate = async () => { gate = undefined; await allow(false); };
  await allow(true);
  await t.waitFor(async () => assert.equal((await asks()).length, 2), { timeout: 20000 });
  await t.waitFor(async () => assert.equal((await ok("chat.conversation.get", { conversation: space.id }, bob)).settings.knowledgeTopics, false));
  assert.deepEqual(await search("Topic"), [], "a disabled space cannot publish an in-flight result");
  await withdrawn();
  await script(subject);
  await allow(true);
  await t.waitFor(async () => assert.equal((await search("Project"))[0]?.name, subject), { timeout: 20000 });
  const next = "Jasperite revised";
  await script(next);
  await ok("chat.message.edit", { conversation: space.id, message: original.id, text: "Project Jasperite revised now uses Onyx." }, bob);
  assert.notEqual((await app.capability("knowledge.entity.get", { id: project.id }, bob)).status, 200);
  await t.waitFor(async () => assert.equal((await search("Project"))[0]?.name, next), { timeout: 20000 });
  assert.deepEqual(await search("Topic"), [], "phrases removed by an edit do not survive its revision");
  await ok("chat.message.remove", { conversation: space.id, message: original.id }, bob);
  assert.deepEqual(await search("Topic"), []);
  await setting(false, 1);
  assert.deepEqual(await search("Customer"), []);
});
