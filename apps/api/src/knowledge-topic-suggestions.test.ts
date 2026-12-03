import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgeEntity, TopicSuggestions } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { KNOWLEDGE_REPOSITORY, type KnowledgeRepository } from "@open-workspace/knowledge-server/repository";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": recurring ontology types require distinct visible current messages and a separate publication", { timeout: 120000 }, async t => {
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const key = "synthetic-shared-topics";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let repository!: KnowledgeRepository;
  const observer: ServerModule = { manifest: { id: "topicobserver", platform: PLATFORM_API, version: "0.1.0", testing: true, requires: [KNOWLEDGE_REPOSITORY] },
    start(_host, services) { repository = services.get(KNOWLEDGE_REPOSITORY); return {}; } };
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,models,files,drive,chat,knowledge,topicobserver",
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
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
  const enabled = (key: string, value: boolean, expectedVersion = 0) => ok("admin.setting.change", { key, value, expectedVersion });
  const selection = { label: "Ceramics", expectedWorkspace: "default", expectedRevision: 0 };
  const list = async (): Promise<TopicSuggestions> => ok("knowledge.ontology.suggestions", {});
  assert.deepEqual(await list(), { enabled: false, suggestions: [] });
  assert.equal((await app.capability("knowledge.ontology.suggestions", {}, bob)).status, 403);
  await enabled("knowledge.extractChatTopics", true);
  await enabled("knowledge.suggestOntologyTypes", true);
  const space = await ok("chat.conversation.create", { kind: "space", name: "Engineering", people: ["bob"] });
  const privateSpace = await ok("chat.conversation.create", { kind: "space", name: "Limited access", people: [] }, bob);
  const dm = await ok("chat.conversation.create", { kind: "direct", people: ["bob"] });
  const allow = (conversation: string, knowledgeTopics: boolean, who = ada) => ok("chat.conversation.update", { conversation, settings: { knowledgeTopics } }, who);
  await allow(space.id, true); await allow(privateSpace.id, true, bob);
  async function publish(conversation: string, text: string, who = ada) {
    const observations = ["Ceramics", "Ceramics", "Bearings"].map(quote => ({ point: 1, kind: "Topic", quote, confidence: 0.93 }));
    const scripted = await fetch("http://127.0.0.1:" + stub.port + "/stub/script", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, responses: [{ text: JSON.stringify({ observations }) }] }) }); assert.ok(scripted.ok);
    const message = await ok("chat.message.send", { conversation, text }, who);
    await t.waitFor(async () => assert.ok((await ok("knowledge.entity.search", { type: "Topic", query: "Ceramics" }, who)).entities.some((e: KnowledgeEntity) => e.resource?.id === message.id)), { timeout: 15000 });
    return message.id;
  }
  const one = await publish(space.id, "Ceramics and Bearings for project one.");
  const two = await publish(space.id, "Ceramics for project two.");
  await publish(privateSpace.id, "Ceramics in the restricted project.", bob);
  await ok("chat.message.send", { conversation: dm.id, text: "Ceramics in a private conversation." }, bob);
  assert.deepEqual((await list()).suggestions, [], "a private space, a DM and duplicate extraction cannot supply the third visible source");
  const three = await publish(space.id, "Ceramics for project three.");
  const answers = (await app.mcp("tools/call", { name: "knowledge_ontology_suggestions", arguments: {} }, ada)).body.result;
  assert.ok(!answers.isError, JSON.stringify(answers));
  const page: TopicSuggestions = JSON.parse(answers.content[0].text);
  assert.equal(page.suggestions.length, 1);
  assert.deepEqual((await ok("knowledge.ontology.suggestions", { after: "Ceramics" })).suggestions, []);
  const [candidate] = page.suggestions;
  assert.deepEqual([candidate.label, candidate.count], ["Ceramics", 3]);
  assert.deepEqual(new Set(candidate.evidence.map(e => e.resource.id)), new Set([one, two, three]));
  assert.ok(candidate.evidence.every(e => e.passage?.anchor.kind === "message" && e.passage.anchor.conversation === space.id));
  await allow(space.id, false);
  assert.deepEqual((await list()).suggestions, []);
  assert.equal((await app.capability("knowledge.ontology.propose", selection, ada)).status, 404);
  const other = await ok("chat.conversation.create", { kind: "space", name: "New projects", people: ["bob"] });
  await allow(other.id, true);
  await publish(other.id, "Ceramics and Bearings together.");
  await publish(other.id, "Ceramics for the second review.");
  const removed = await publish(other.id, "Ceramics for a withdrawn review.");
  assert.equal((await list()).suggestions[0].count, 3);

  // Withdraw the decisive source after the HTTP request starts, just before its real write transaction.
  const write = repository.writeMappings.bind(repository);
  let reached!: () => void, resume!: () => void;
  const paused = new Promise<void>(resolve => { reached = resolve; }), released = new Promise<void>(resolve => { resume = resolve; });
  const duringReview = t.mock.method(repository, "writeMappings", async (...args: Parameters<typeof write>) => {
    reached(); await released; return write(...args);
  }, { times: 1 });
  const pending = app.capability("knowledge.ontology.propose", selection, ada);
  try { await paused; await ok("chat.message.remove", { conversation: other.id, message: removed }); }
  finally { resume(); }
  assert.equal((await pending).status, 404);
  duringReview.mock.restore();
  assert.equal((await ok("knowledge.ontology.settings", {})).revision, 0);
  assert.deepEqual((await list()).suggestions, []);
  await publish(other.id, "Ceramics for the replacement review.");
  const proposed = (await app.mcp("tools/call", { name: "knowledge_ontology_propose", arguments: selection }, ada)).body.result;
  assert.ok(!proposed.isError, JSON.stringify(proposed));
  const draft = JSON.parse(proposed.content[0].text); const term = draft.mappings[0];
  assert.equal(draft.published, 0); assert.equal(term.topic, "Ceramics"); assert.equal(term.id, "org.Ceramics");
  assert.equal((await ok("knowledge.ontology.propose", selection)).revision, draft.revision);
  assert.deepEqual((await list()).suggestions, []);
  assert.ok(!(await ok("knowledge.ontology.describe", {})).types.some((e: { id: string }) => e.id === term.id));
  const reviewed = await ok("knowledge.ontology.change", { expectedWorkspace: "default", expectedRevision: draft.revision, action: "draft", mappings: [{ ...term, description: "A manufacturing material" }] });
  await ok("knowledge.ontology.change", { expectedWorkspace: "default", expectedRevision: reviewed.revision, action: "publish" });
  assert.equal((await ok("knowledge.entity.search", { query: "Ceramics", type: term.id })).entities.length, 3);
  const different = (await ok("knowledge.entity.search", { query: "Bearings", type: "Topic" })).entities.find((entity: KnowledgeEntity) => entity.name === "Bearings");
  assert.ok(different);
  assert.equal((await app.capability("knowledge.ontology.apply", { version: reviewed.revision + 1, term: term.id, example: { id: different.id } }, ada)).status, 404);
  const pendingRemoval = await ok("knowledge.ontology.change", { expectedWorkspace: "default", expectedRevision: reviewed.revision + 1, action: "draft", mappings: [] });
  assert.deepEqual((await list()).suggestions, [], "a type still published remains classified during draft removal");
  assert.equal((await app.capability("knowledge.ontology.propose", { ...selection, expectedRevision: pendingRemoval.revision }, ada)).status, 404);
  await enabled("knowledge.suggestOntologyTypes", false, 1);
  assert.deepEqual(await list(), { enabled: false, suggestions: [] });
  assert.equal((await app.capability("knowledge.ontology.propose", selection, ada)).status, 404);
});
