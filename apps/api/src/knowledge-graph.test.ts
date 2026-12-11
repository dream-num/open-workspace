import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import type { EntityNeighbourhood, EntitySearchResult, KnowledgeEntity, KnowledgeSearchPage, OntologyDescription } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES, type IndexedSource } from "@open-workspace/server-core/knowledge";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The knowledge graph (KG2; docs/requirements-knowledge.md), on both databases, over HTTP and MCP, with the worker in
 * the server and the Matrix stand-in of tests/support as the organization's homeserver: KAT-03 and KAT-06.
 *
 * Chat and Drive state what their own events say. No module has projects, customers, decisions or action items yet, so
 * a module made for this test declares them as any module would: types and facts in its manifest, its things offered
 * to the content index with readers of their own. Nothing in it reaches around the knowledge module.
 */

const KEY = "knowledge-graph-test-key";

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", code => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

interface Thing { type: string; id: string; name: string; readers: string[] }

/** Projects, accounts, decisions and action items, each read by the people it names and by nobody else. */
function graphFixture(): ServerModule {
  const things = new Map<string, Thing>();
  const kinds = ["project", "account", "decision", "action"].map(kind => "graphfixture." + kind);
  const event = (type: string, fields: string[]): EventDefinition => ({
    type, version: 1, description: "Something the test's projects say happened, by the ids of what it is about.",
    data: { type: "object", required: fields, additionalProperties: false, properties: Object.fromEntries(fields.map(field => [field, { type: "string" }])) },
  });
  const project = { type: "Project", resource: "graphfixture.project", id: "project" };
  const account = { type: "graphfixture.Account", resource: "graphfixture.account", id: "account" };
  const decision = { type: "Decision", resource: "graphfixture.decision", id: "decision" };
  const action = { type: "ActionItem", resource: "graphfixture.action", id: "action" };
  const definition: CapabilityDefinition = {
    acts: [{ act: "edit", resource: "test.fixture" }], id: "graphfixture.thing.record", version: 1, module: "graphfixture", kind: "command", effect: "write", idempotent: false, execution: "inline", openWorld: false,
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
    description: "Keeps a thing of the test's projects with its readers, when one is given, and publishes the named event about it. A fixture of the tests.",
    input: { type: "object", required: ["event", "data"], additionalProperties: false, properties: {
      event: { type: "string" }, data: { type: "object" },
      thing: { type: "object", required: ["type", "id", "name", "readers"], additionalProperties: false,
        properties: { type: { type: "string" }, id: { type: "string" }, name: { type: "string" }, readers: { type: "array", items: { type: "string" } } } },
    } },
    output: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
  };
  return {
    manifest: {
      id: "graphfixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [EVENTS], optional: [PASSAGE_SOURCES],
      configuration: [{ key: "graphfixture.showProjects", version: 1, label: "Show projects", description: "Offer projects in this organization.",
        type: "boolean", default: true, scopes: ["organization"], effect: "live" }],
      events: [
        event("graphfixture.project.created", ["project", "owner"]), event("graphfixture.project.joined", ["project", "member"]),
        event("graphfixture.decision.recorded", ["decision", "project"]), event("graphfixture.action.assigned", ["action", "project", "assignee"]),
        event("graphfixture.account.created", ["account"]), event("graphfixture.account.mentioned", ["account", "message"]),
      ],
      knowledge: {
        types: [{ id: "graphfixture.Account", description: "A customer the test's sales team looks after.", kindOf: "Customer" }],
        facts: [
          { event: "graphfixture.project.created", source: { resource: "graphfixture.project", id: "project" }, relations: [{ type: "owns", from: { type: "Person", principal: "owner" }, to: project }] },
          { event: "graphfixture.project.joined", source: { resource: "graphfixture.project", id: "project" }, relations: [{ type: "memberOf", from: { type: "Person", principal: "member" }, to: project }] },
          { event: "graphfixture.decision.recorded", source: { resource: "graphfixture.decision", id: "decision" },
            relations: [{ type: "partOf", from: decision, to: project }, { type: "authorOf", from: { actor: true }, to: decision }] },
          { event: "graphfixture.action.assigned", source: { resource: "graphfixture.action", id: "action" },
            relations: [{ type: "partOf", from: action, to: project }, { type: "assignedTo", from: action, to: { type: "Person", principal: "assignee" } }] },
          { event: "graphfixture.account.created", source: { resource: "graphfixture.account", id: "account" }, relations: [{ type: "owns", from: { actor: true }, to: account }] },
          // A fact about an account taken from a message of Chat: Chat alone says who may read that source.
          { event: "graphfixture.account.mentioned", source: { resource: "chat.message", id: "message" },
            relations: [{ type: "mentions", from: { type: "Message", resource: "chat.message", id: "message" }, to: account }] },
        ],
      },
    },
    start(_host, services) {
      const events = services.get(EVENTS);
      const source = (type: string): IndexedSource => ({
        module: "graphfixture", events: [],
        existing: async () => ({ resources: [] }),
        affected: async () => [],
        async read(resource) {
          const thing = things.get(resource.id);
          if (!thing || thing.type !== type) return undefined;
          return { resource, places: [], revision: "1", updatedAt: 1, passages: [{ key: "name", anchor: { kind: "file" }, language: "en", text: thing.name }] };
        },
        async readableRevisions(context, resources) {
          return resources.map(resource => {
            const thing = resource.workspace === context.workspace ? things.get(resource.id) : undefined;
            return thing && thing.type === type && thing.readers.includes(context.actor.id) ? "1" : undefined;
          });
        },
      });
      for (const kind of kinds) services.find(PASSAGE_SOURCES)?.register(kind, source(kind));
      return { capabilities: [{
        definition,
        async run(input, context) {
          const { event: type, data, thing } = input as { event: string; data: object; thing?: Thing };
          if (thing) things.set(thing.id, thing);
          await events.publish(context, type, data);
          return { ok: true };
        },
      }] };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": the graph is built from what modules' events state and shown only through sources the caller may read, over HTTP and MCP (KAT-03, KAT-06)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const { database, capability, mcp, person, app } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,chat,knowledge,automation,graphfixture",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
    WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: KEY,
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, graphFixture()]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member");
  // An owner of the organization who is in nothing: the role gives no reading of the graph (KNO-003).
  const hedy = await person("hedy", "owner");
  const call = async (id: string, input: object, actor: Headers = ada) => {
    const answer = await capability(id, input, actor);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  const tool = async (name: string, input: object, actor: Headers) => (await mcp("tools/call", { name, arguments: input }, actor)).body.result as { isError?: boolean; content: { text: string }[] };
  const told = async <T>(name: string, input: object, actor: Headers) => {
    const result = await tool(name, input, actor);
    assert.notEqual(result.isError, true, name + ": " + JSON.stringify(result));
    return JSON.parse(result.content[0].text) as T;
  };
  const record = (event: string, data: object, thing?: Thing, actor: Headers = ada) => call("graphfixture.thing.record", { event: "graphfixture." + event, data, ...(thing ? { thing } : {}) }, actor);
  const ref = (type: string, id: string): ResourceRef => ({ workspace: "default", type, id });
  const related = (input: object, actor: Headers = ada) => call("knowledge.entity.related", input, actor) as Promise<EntityNeighbourhood>;
  const entity = (input: object, actor: Headers = ada) => call("knowledge.entity.get", input, actor) as Promise<KnowledgeEntity>;
  const hidden = async (id: string, input: object, actor: Headers) => assert.equal((await capability(id, input, actor)).status, 404, id + " " + JSON.stringify(input));
  /** Asks until the graph has caught up with what the events said. */
  async function until<T>(ask: () => Promise<T>, holds: (answer: T) => boolean) {
    const end = Date.now() + 30_000;
    for (;;) {
      const answer = await ask().catch(() => undefined);
      if (answer !== undefined && holds(answer)) return answer;
      assert.ok(Date.now() < end, "The graph did not get there: " + JSON.stringify(answer));
      await wait(75);
    }
  }
  /** A neighbourhood as lines: `from type to`, by the ends' names or principals, sorted. */
  const lines = (found: EntityNeighbourhood) => {
    const known = new Map([found.entity, ...found.entities].map(each => [each.id, each.name ?? each.principal ?? each.resource?.id]));
    return found.relations.map(relation => `${known.get(relation.from)} ${relation.type} ${known.get(relation.to)}`).sort();
  };

  // A project with an owner and a member, two decisions and two action items; one of each only some people read.
  const everyone = ["ada", "grace", "bob"];
  await record("project.created", { project: "apollo", owner: "ada" }, { type: "graphfixture.project", id: "apollo", name: "Apollo launch", readers: everyone });
  await record("project.joined", { project: "apollo", member: "grace" });
  await record("decision.recorded", { decision: "d1", project: "apollo" }, { type: "graphfixture.decision", id: "d1", name: "Ship Apollo in March", readers: everyone });
  await record("decision.recorded", { decision: "d2", project: "apollo" }, { type: "graphfixture.decision", id: "d2", name: "Cut the Apollo budget", readers: ["ada"] });
  await record("action.assigned", { action: "a1", project: "apollo", assignee: "grace" }, { type: "graphfixture.action", id: "a1", name: "Draft the Apollo announcement", readers: everyone });
  await record("action.assigned", { action: "a2", project: "apollo", assignee: "grace" }, { type: "graphfixture.action", id: "a2", name: "Negotiate Apollo pricing", readers: ["ada", "grace"] });
  const apollo = { type: "Project", resource: ref("graphfixture.project", "apollo") };
  const whole = await until(() => related({ ...apollo, depth: 2 }), found => found.relations.length === 10);
  assert.deepEqual(lines(whole), [
    "Cut the Apollo budget partOf Apollo launch", "Draft the Apollo announcement assignedTo grace", "Draft the Apollo announcement partOf Apollo launch",
    "Negotiate Apollo pricing assignedTo grace", "Negotiate Apollo pricing partOf Apollo launch", "Ship Apollo in March partOf Apollo launch",
    "ada authorOf Cut the Apollo budget", "ada authorOf Ship Apollo in March", "ada owns Apollo launch", "grace memberOf Apollo launch",
  ]);

  // KAT-06: an outside agent with Bob's token starts from the ontology, searches, then follows the project's relations.
  const agent = (await app("Bob's agent", bob, "read")).headers;
  const ontology = await told<OntologyDescription>("knowledge_ontology_describe", {}, agent);
  const typed = (id: string) => ontology.types.find(type => type.id === id);
  for (const id of ["Person", "Group", "Organization", "Agent", "Document", "Folder", "Drive", "Site", "Conversation", "Message", "Mail", "Meeting", "Event", "Todo", "ActionItem", "Decision", "Project", "Customer", "Topic"]) {
    assert.equal(typed(id)?.module, "core", id);
  }
  assert.deepEqual([typed("graphfixture.Account")?.module, typed("graphfixture.Account")?.kindOf, typed("graphfixture.Account")?.resources], ["graphfixture", "Customer", ["graphfixture.account"]]);
  assert.deepEqual([typed("Project")?.resources, typed("Message")?.resources, typed("Document")?.resources, typed("Conversation")?.resources],
    [["graphfixture.project"], ["chat.message"], ["drive.file"], ["chat.conversation"]]);
  assert.equal(typed("Person")?.sameAs, "https://schema.org/Person");
  assert.deepEqual(ontology.relations.find(relation => relation.id === "authorOf")?.events, ["chat.message.created", "files.file.created", "graphfixture.decision.recorded"]);
  assert.deepEqual(ontology.relations.find(relation => relation.id === "decidedIn")?.events, []);
  assert.deepEqual(await call("knowledge.ontology.describe", {}, bob), ontology);

  const searched = await told<KnowledgeSearchPage>("knowledge_search", { query: "Apollo" }, agent);
  assert.deepEqual(searched.passages.map(passage => passage.resource.id).sort(), ["a1", "apollo", "d1"]);
  assert.equal(searched.relatedClues, undefined);
  const expanded = await told<KnowledgeSearchPage>("knowledge_search", { query: "launch", expandEntities: true }, agent);
  assert.deepEqual(expanded.passages.map(passage => passage.resource.id), ["apollo"]);
  assert.deepEqual(expanded.relatedClues?.map(clue => clue.passage.resource.id).sort(), ["a1", "d1"]);
  assert.ok(expanded.relatedClues?.every(clue => clue.relation === "partOf" && clue.passage.anchor.kind === "file"));
  assert.doesNotMatch(JSON.stringify(expanded), /budget|pricing/);
  const siblings = await told<KnowledgeSearchPage>("knowledge_search", { query: "announcement", expandEntities: true }, agent);
  assert.deepEqual(siblings.passages.map(passage => passage.resource.id), ["a1"]);
  assert.ok(siblings.relatedClues?.some(clue => clue.passage.resource.id === "d1"));
  assert.doesNotMatch(JSON.stringify(siblings), /budget|pricing/);
  const decisions = await call("knowledge.search", { query: "Apollo", entityType: "Decision" }, bob);
  assert.deepEqual(decisions.passages.map((p: { resource: ResourceRef }) => p.resource.id), ["d1"]);
  const found = await told<EntitySearchResult>("knowledge_entity_search", { query: "Apollo launch", type: "Project" }, agent);
  assert.deepEqual(found.entities.map(each => [each.type, each.name, each.resource]), [["Project", "Apollo launch", apollo.resource]]);
  const project = found.entities[0];
  // Organization mappings preserve published versions and only project an example the caller still sees.
  const recordType = { id: "org.Launch", kind: "type", source: "Project", description: "An organization launch.",
    fields: [{ name: "label", source: "name" }] };
  const ownerRelation = { id: "org.launchOwner", kind: "relation", source: "owns", description: "Who owns a launch." };
  const mappings = [recordType, ownerRelation];
  const change = (action: string, expectedRevision: number, extra: object = {}) =>
    ({ action, expectedRevision, expectedWorkspace: "default", ...extra });
  assert.equal((await capability("knowledge.ontology.change", change("draft", 0, { mappings }), bob)).status, 403);
  assert.equal((await capability("knowledge.ontology.change", change("draft", 0, { mappings: [recordType, recordType] }), ada)).status, 400);
  const proposal = await call("knowledge.ontology.preview", { mappings, term: recordType.id, example: { id: project.id } });
  assert.deepEqual(proposal.added, ["org.Launch", "org.launchOwner"]);
  assert.deepEqual(proposal.sample.fields, { label: "Apollo launch" });
  await hidden("knowledge.ontology.preview", { mappings, term: recordType.id, example: { id: project.id } }, hedy);
  await call("knowledge.ontology.change", change("draft", 0, { mappings }));
  assert.ok(!(await call("knowledge.ontology.describe", {}, bob)).types.some((entry: { id: string }) => entry.id === recordType.id));
  assert.equal((await capability("knowledge.ontology.change", change("publish", 0), ada)).status, 409);
  assert.equal((await call("knowledge.ontology.change", change("publish", 1))).published, 2);
  const pinned = { version: 2, term: recordType.id, example: { id: project.id } };
  const workflow = { document: { dsl: "1.0.0", namespace: "default", name: "launch-lookup", version: "1.0.0", title: "Launch lookup" },
    do: [{ lookup: { call: "knowledge.ontology.apply:1@default", with: pinned } }] };
  const visibleFlow = await call("automation.flow.create", { definition: workflow });
  await call("automation.flow.turnon", { id: visibleFlow.id, revision: visibleFlow.draftRevision });
  const privateFlow = await call("automation.flow.create", { definition: workflow }, bob);
  assert.ok((await call("automation.starter.list", {})).some((s: { type: string }) => s.type === "graphfixture.decision.recorded"));
  assert.ok((await call("automation.function.list", {})).some((f: { id: string }) => f.id === "graphfixture.thing.record"));
  assert.ok((await call("admin.setting.list", { scope: "organization" })).some((s: { key: string }) => s.key === "graphfixture.showProjects"));
  assert.deepEqual((await call("knowledge.ontology.apply", pinned, bob)).fields, { label: "Apollo launch" });
  assert.equal((await entity({ type: recordType.id, resource: apollo.resource }, bob)).type, recordType.id);
  assert.equal((await call("knowledge.entity.search", { query: "Apollo launch", type: recordType.id }, bob)).entities[0].id, project.id);
  const aliases = await related({ id: project.id, relations: [ownerRelation.id] }, bob);
  assert.ok(aliases.relations.length && aliases.relations.every(edge => edge.type === ownerRelation.id));
  await hidden("knowledge.ontology.apply", pinned, hedy);
  await call("knowledge.ontology.change", change("draft", 2, { mappings: [{ ...recordType, fields: [{ name: "label", source: "resourceId" }] }, ownerRelation] }));
  await call("knowledge.ontology.change", change("publish", 3));
  assert.deepEqual((await call("knowledge.ontology.apply", { ...pinned, version: 4 }, bob)).fields, { label: "apollo" });
  assert.deepEqual((await told<{ fields: object }>("knowledge_ontology_apply", pinned, agent)).fields, { label: "Apollo launch" });
  const run = await call("automation.flow.run", { id: visibleFlow.id, mode: "live" });
  const completed = await until(() => call("automation.run.get", { id: run.run }), result => result.state === "done" || result.state === "failed");
  assert.equal(completed.state, "done", JSON.stringify(completed.steps));
  assert.deepEqual(completed.answer.fields, { label: "Apollo launch" });
  const rollback = await call("knowledge.ontology.preview", { version: 2 });
  assert.deepEqual(rollback.changed, [recordType.id]);
  assert.deepEqual(rollback.flows, [{ id: visibleFlow.id, name: visibleFlow.name }]);
  assert.ok(!rollback.flows.some((flow: { id: string }) => flow.id === privateFlow.id));
  const restored = await call("knowledge.ontology.change", change("restore", 4, { version: 2 }));
  assert.deepEqual(restored.versions, [5, 4, 2]);
  assert.deepEqual((await call("knowledge.ontology.apply", { ...pinned, version: 5 }, bob)).fields, { label: "Apollo launch" });
  await call("drive.file.trash", { id: privateFlow.id }, bob);
  await call("drive.file.trash", { id: visibleFlow.id });
  assert.deepEqual((await told<EntitySearchResult>("knowledge_entity_search", { query: "Apollo" }, agent)).entities.map(each => each.name).sort(),
    ["Apollo launch", "Draft the Apollo announcement", "Ship Apollo in March"]);

  // The project's people, decisions and action items that Bob may see, each with its sources; nothing of the rest.
  const bobs = await told<EntityNeighbourhood>("knowledge_entity_related", { id: project.id, depth: 2 }, agent);
  assert.deepEqual(lines(bobs), [
    "Draft the Apollo announcement assignedTo grace", "Draft the Apollo announcement partOf Apollo launch", "Ship Apollo in March partOf Apollo launch",
    "ada authorOf Ship Apollo in March", "ada owns Apollo launch", "grace memberOf Apollo launch",
  ]);
  assert.deepEqual(bobs.entities.map(each => [each.type, each.name]).sort(), [["ActionItem", "Draft the Apollo announcement"], ["Decision", "Ship Apollo in March"], ["Person", "ada"], ["Person", "grace"]]);
  for (const relation of bobs.relations) {
    assert.ok(relation.sources.length >= 1, relation.id);
    for (const source of relation.sources) {
      assert.equal(source.origin, "module");
      // A source opens at its place: the passage that is it, read under Bob's own access.
      const passage = await told<{ resource: ResourceRef }>("knowledge_passage_get", { id: source.passage!.id }, agent);
      assert.deepEqual(passage.resource, source.resource);
    }
  }
  assert.deepEqual(bobs.relations.find(relation => relation.type === "owns")?.sources.map(source => source.resource), [apollo.resource]);
  for (const each of [bobs.entity, ...bobs.entities]) assert.ok(each.sources.length >= 1, each.id);
  for (const secret of ['"d2"', '"a2"', "Cut the", "Negotiate"]) assert.equal(JSON.stringify(bobs).includes(secret), false, secret);
  // The same over HTTP, by what the entity is; one level; chosen relations; a page at a time, over what Bob sees only.
  assert.deepEqual(await related({ ...apollo, depth: 2 }, bob), bobs);
  assert.deepEqual(lines(await related(apollo, bob)), ["Draft the Apollo announcement partOf Apollo launch", "Ship Apollo in March partOf Apollo launch", "ada owns Apollo launch", "grace memberOf Apollo launch"]);
  assert.deepEqual(lines(await related({ ...apollo, depth: 3, relations: ["partOf"] }, bob)), ["Draft the Apollo announcement partOf Apollo launch", "Ship Apollo in March partOf Apollo launch"]);
  const paged: string[] = [];
  for (let cursor: string | undefined, pages = 0; ; pages += 1) {
    const page = await related({ ...apollo, depth: 2, limit: 4, ...(cursor ? { cursor } : {}) }, bob);
    paged.push(...page.relations.map(relation => relation.id));
    cursor = page.nextCursor;
    if (!cursor) { assert.equal(pages, 1); break; }
  }
  assert.deepEqual(paged, bobs.relations.map(relation => relation.id));
  // Exactly as many as Bob sees leaves no next page, whatever else the project has.
  assert.equal((await related({ ...apollo, depth: 2, limit: 6 }, bob)).nextCursor, undefined);
  assert.equal((await capability("knowledge.entity.related", { ...apollo, cursor: "bm8" }, bob)).status, 400);
  // What Bob may not read does not exist for him, by id, by what it is, or as a place to start from.
  const budget = await entity({ type: "Decision", resource: ref("graphfixture.decision", "d2") });
  assert.equal(budget.name, "Cut the Apollo budget");
  await hidden("knowledge.entity.get", { id: budget.id }, bob);
  await hidden("knowledge.entity.get", { type: "Decision", resource: ref("graphfixture.decision", "d2") }, bob);
  await hidden("knowledge.entity.related", { id: budget.id }, bob);
  await hidden("knowledge.search", { query: "Apollo", entity: budget.id }, bob);
  assert.equal((await tool("knowledge_entity_get", { id: budget.id }, agent)).isError, true);
  await hidden("knowledge.entity.get", apollo, hedy);
  await hidden("knowledge.entity.get", { id: "no-such-entity" }, ada);
  for (const input of [{}, { id: project.id, type: "Project" }, { type: "Project" }, { type: "Project", resource: apollo.resource, principal: "ada" }, { type: "Project", resource: { ...apollo.resource, workspace: "other" } }]) {
    assert.equal((await capability("knowledge.entity.get", input, bob)).status, 400, JSON.stringify(input));
  }
  // A search limited to an entity: the passages of the resource it is and of the sources that speak of it, cut to the caller.
  const about = async (actor: Headers) => (await call("knowledge.search", { query: "Apollo", entity: project.id }, actor) as KnowledgeSearchPage).passages.map(passage => passage.resource.id).sort();
  assert.deepEqual([await about(bob), await about(ada)], [["a1", "apollo", "d1"], ["a1", "a2", "apollo", "d1", "d2"]]);

  // KAT-03: a direct message between Ada and Grace speaks of a customer everybody may read.
  await record("account.created", { account: "acme" }, { type: "graphfixture.account", id: "acme", name: "Acmecorp account", readers: everyone });
  const acme = { type: "graphfixture.Account", resource: ref("graphfixture.account", "acme") };
  const direct = await call("chat.conversation.create", { kind: "direct", people: ["grace"] });
  const secret = await call("chat.message.send", { conversation: direct.id, text: "Acmecorp will leave if the price rises" });
  await record("account.mentioned", { account: "acme", message: secret.id });
  const message = { type: "Message", resource: ref("chat.message", secret.id) }, conversation = { type: "Conversation", resource: ref("chat.conversation", direct.id) };
  // Ada and Grace find it: the message, who wrote it, where, and the customer it speaks of, each taken from the message.
  const text = "Acmecorp will leave if the price rises";
  const adas = await until(() => related(acme), found => found.relations.length === 2);
  assert.deepEqual(lines(adas), [`${text} mentions Acmecorp account`, "ada owns Acmecorp account"]);
  assert.deepEqual(adas.relations.find(relation => relation.type === "mentions")?.sources.map(source => [source.resource, source.passage?.anchor]), [[message.resource, { kind: "message", conversation: direct.id }]]);
  const said = await until(() => related(message), found => found.relations.length === 3);
  assert.deepEqual(lines(said), [`${text} mentions Acmecorp account`, `${text} partOf ${direct.id}`, `ada authorOf ${text}`]);
  assert.deepEqual([lines(await related(acme, grace)), lines(await related(message, grace))], [lines(adas), lines(said)]);
  const messageEntity = await entity(message, grace);
  assert.deepEqual([messageEntity.type, messageEntity.name, messageEntity.resource], ["Message", text, message.resource]);
  const conversationEntity = await entity(conversation, grace);
  assert.deepEqual([conversationEntity.type, conversationEntity.name, conversationEntity.sources.map(source => source.resource)], ["Conversation", undefined, [message.resource]]);
  const names = async (query: object, actor: Headers) => (await call("knowledge.entity.search", query, actor) as EntitySearchResult).entities.map(each => each.name).sort();
  assert.deepEqual(await names({ query: "Acmecorp" }, grace), ["Acmecorp account", text]);
  assert.deepEqual(await names({ query: "Acmecorp", type: "Message" }, ada), [text]);

  // Bob, a member of the organization, and Hedy, an owner of it, find none of it: not by search, not by `related`, not
  // through the customer's entity, not by naming what they could guess, over HTTP or MCP.
  for (const [outsider, headers] of [["bob", bob], ["bob's agent", agent]] as const) {
    const passages = (await call("knowledge.search", { query: "Acmecorp price rises" }, headers) as KnowledgeSearchPage).passages;
    assert.deepEqual(passages.map(passage => passage.resource.id), ["acme"], outsider);
    assert.deepEqual(((await call("knowledge.search", { query: "Acmecorp", entity: adas.entity.id }, headers)) as KnowledgeSearchPage).passages.map(passage => passage.resource.id), ["acme"], outsider);
    assert.deepEqual(await names({ query: "Acmecorp" }, headers), ["Acmecorp account"], outsider);
    assert.deepEqual(await names({ query: "price rises" }, headers), [], outsider);
    const through = await related(acme, headers);
    assert.deepEqual(lines(through), ["ada owns Acmecorp account"], outsider);
    assert.deepEqual(through.entities.map(each => [each.type, each.principal]), [["Person", "ada"]], outsider);
    // Further out, the walk goes on through what Bob sees, the project and its decision, and never through the message.
    const far = await related({ ...acme, depth: 3, limit: 200 }, headers);
    assert.deepEqual(lines(far), [
      "Draft the Apollo announcement partOf Apollo launch", "Ship Apollo in March partOf Apollo launch", "ada authorOf Ship Apollo in March",
      "ada owns Acmecorp account", "ada owns Apollo launch", "grace memberOf Apollo launch",
    ], outsider);
    const writer = await related({ type: "Person", principal: "ada", depth: 3, limit: 200 }, headers);
    for (const answer of [through, far, writer]) {
      assert.equal(answer.nextCursor, undefined);
      for (const leak of [secret.id, direct.id, messageEntity.id, conversationEntity.id, "price rises"]) assert.equal(JSON.stringify(answer).includes(leak), false, outsider + " " + leak);
    }
    assert.deepEqual(lines(await related({ type: "Person", principal: "ada", relations: ["mentions", "partOf"], depth: 3 }, headers)), [], outsider);
    for (const input of [message, conversation, { id: messageEntity.id }, { id: conversationEntity.id }]) {
      await hidden("knowledge.entity.get", input, headers);
      await hidden("knowledge.entity.related", { ...input, depth: 3 }, headers);
    }
    await hidden("knowledge.search", { query: "Acmecorp", entity: messageEntity.id }, headers);
  }
  const viaMcp = await told<EntityNeighbourhood>("knowledge_entity_related", acme, agent);
  assert.deepEqual(lines(viaMcp), ["ada owns Acmecorp account"]);
  assert.deepEqual((await told<EntitySearchResult>("knowledge_entity_search", { query: "Acmecorp price rises" }, agent)).entities.map(each => each.name), ["Acmecorp account"]);
  assert.deepEqual((await told<KnowledgeSearchPage>("knowledge_search", { query: "Acmecorp price rises" }, agent)).passages.map(passage => passage.resource.id), ["acme"]);
  for (const input of [message, { id: messageEntity.id }, { id: conversationEntity.id }]) {
    assert.equal((await tool("knowledge_entity_get", input, agent)).isError, true);
    assert.equal((await tool("knowledge_entity_related", input, agent)).isError, true);
  }
  for (const input of [message, conversation, acme, { type: "Person", principal: "ada" }]) await hidden("knowledge.entity.get", input, hedy);
  assert.deepEqual((await call("knowledge.search", { query: "Acmecorp" }, hedy) as KnowledgeSearchPage).passages, []);
  assert.deepEqual(await names({ query: "Acmecorp" }, hedy), []);

  // A space Bob is in: what Chat's own events say reaches him there, and only there.
  const space = await call("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob"] });
  const posted = await call("chat.message.send", { conversation: space.id, text: "Launchword is agreed" }, bob);
  const inSpace = await until(() => related({ type: "Message", resource: ref("chat.message", posted.id) }, bob), found => found.relations.length === 2);
  assert.deepEqual(lines(inSpace), [`Launchword is agreed partOf ${space.id}`, "bob authorOf Launchword is agreed"]);
  await hidden("knowledge.entity.get", { type: "Message", resource: ref("chat.message", posted.id) }, grace);
  assert.deepEqual(lines(await related({ type: "Person", principal: "ada", depth: 2, relations: ["authorOf"] }, bob)), ["ada authorOf Ship Apollo in March"]);

  // Who made a document, from Drive's own event: shown with the file, to whoever may read the file at that moment.
  const plan = await call("office.document.create", { kind: "doc", name: "Launchplan", text: "The plan of the launch" });
  const document = { type: "Document", resource: ref("drive.file", plan.id) };
  assert.deepEqual(lines(await until(() => related(document), found => found.relations.length === 1)), ["ada authorOf Launchplan"]);
  await hidden("knowledge.entity.get", document, bob);
  await call("drive.access.grant", { id: plan.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
  assert.equal((await entity(document, bob)).name, "Launchplan");
  assert.ok(lines(await related({ type: "Person", principal: "ada" }, bob)).includes("ada authorOf Launchplan"));
  await call("drive.access.revoke", { id: plan.id, subject: { kind: "user", id: "bob" } });
  await hidden("knowledge.entity.get", document, bob);
  assert.equal(lines(await related({ type: "Person", principal: "ada" }, bob)).includes("ada authorOf Launchplan"), false);

  // Removed, the message is no source at the next query, and what was taken from it leaves the graph (KAT-04).
  await call("chat.message.remove", { conversation: direct.id, message: secret.id });
  assert.deepEqual(lines(await related(acme)), ["ada owns Acmecorp account"]);
  await hidden("knowledge.entity.get", message, grace);
  await until(() => database.knowledge.entities("default", [messageEntity.id, conversationEntity.id]), left => left.length === 0);
  assert.deepEqual((await database.knowledge.relationsOf("default", [adas.entity.id], { limit: 10 })).map(relation => relation.type), ["owns"]);

  // A module the organization turned off adds nothing to its ontology, and what it stated is not shown (KNO-011).
  const pluginFlow = await call("automation.flow.create", { definition: { document: { ...workflow.document, name: "plugin-event-record" },
    do: [{ record: { call: "graphfixture.thing.record:1@default", with: { event: "graphfixture.decision.recorded", data: {} } } }] } });
  await call("workspace.module.turn", { module: "graphfixture", on: false });
  const unavailable = await call("automation.flow.verify", { id: pluginFlow.id, revision: pluginFlow.draftRevision });
  assert.ok(unavailable.findings.some((f: { severity: string; pointer?: string }) => f.severity === "error" && f.pointer === "/do/0/record/call"), JSON.stringify(unavailable.findings));
  const without = await call("knowledge.ontology.describe", {}, bob) as OntologyDescription;
  assert.equal(without.types.some(type => type.module === "graphfixture"), false);
  assert.deepEqual(without.types.find(type => type.id === "Project")?.resources, []);
  await hidden("knowledge.entity.get", apollo, bob);
  await hidden("knowledge.entity.get", apollo, ada);
  assert.deepEqual(lines(await related({ type: "Person", principal: "bob" }, bob)), ["bob authorOf Launchword is agreed"]);
  await call("workspace.module.turn", { module: "graphfixture", on: true });
  assert.equal((await entity(apollo, bob)).name, "Apollo launch");

  // An administrator switches Chat's indexing off: the facts taken from its messages leave with their passages (KAT-05).
  const postedEntity = await entity({ type: "Message", resource: ref("chat.message", posted.id) }, bob);
  const off = await call("admin.indexing.change", { module: "chat", enabled: false, expectedVersion: 0, expectedWorkspace: "default" });
  assert.equal(off.effective, false);
  await hidden("knowledge.entity.get", { id: postedEntity.id }, bob);
  assert.deepEqual(await database.knowledge.entities("default", [postedEntity.id]), []);
  assert.deepEqual(lines(await related({ type: "Person", principal: "ada", relations: ["owns"] }, bob)), ["ada owns Acmecorp account", "ada owns Apollo launch"]);
});
