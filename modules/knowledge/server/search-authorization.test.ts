import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { createBitemporalKnowledge } from "./bitemporal.ts";
import { knowledgeGraph } from "./graph.ts";
import { ontologyOf } from "./ontology.ts";
import type { IndexQuery, KnowledgeRepository, StoredBitemporalFact } from "./repository.ts";
import { hybrid } from "./ranker.ts";
import { knowledgeService } from "./service.ts";
import { passageSources } from "./sources.ts";
import { workspaceSearch } from "./workspace-search.ts";

const reader: ExecutionContext = {
  workspace: "acme", actor: { id: "ada", name: "Ada", kind: "person" }, role: "member", scopes: ["read"], channel: "http", requestId: "search",
};
const agent: ExecutionContext = { ...reader, delegation: {
  client: "report", grant: "limited", name: "Report", rules: { blockedSensitivityLabels: [" Confidential "] },
} };
const file = (id: string, type = "drive.file"): ResourceRef => ({ workspace: reader.workspace, type, id });
const passage = (resource: ResourceRef): KnowledgePassage => ({
  id: resource.id, revision: "live", resource, language: "en", text: "Revenue", anchor: { kind: "file" }, updatedAt: 1,
});
const missing = (error: unknown) => isWorkspaceError(error) && error.code === "not_found";

function fixture(resources: ResourceRef[], withLabels = true) {
  const now = () => 100;
  const { types, port } = passageSources();
  const calls: { ref: string; type?: string; mode?: string }[] = [];
  const queries: IndexQuery[] = [];
  const hits = resources.map(passage);
  for (const type of ["drive.file", "decisions.policy"]) {
    port.register(type, {
      module: type.split(".")[0], events: [], async affected() { return []; }, async existing() { return { resources: [] }; },
      async read() { return undefined; },
      async readableRevisions(_context, refs, mode, entityType) {
        return refs.map(ref => {
          calls.push({ ref: ref.id, type: entityType, mode });
          if (ref.id === "protected") return "live:protected";
          if (ref.id === "expired" && entityType === "Policy") return undefined;
          return "live";
        });
      },
    });
  }
  const authorization = withLabels ? { async indexTokensFor(ref: ResourceRef) {
    return { allow: ["org:acme"], labels: ref.id.startsWith("secret") ? ["label:confidential"] : [] };
  } } : undefined;
  const facts = resources.map((ref): StoredBitemporalFact => ({
    id: ref.id, workspace: reader.workspace, factKey: "revenue", subjectId: "sales", subjectType: "Project", predicate: "revenue",
    sourceResource: ref, sourceModule: "drive", origin: "module", validFrom: 1, validTo: null, recordedAt: 1, supersededAt: null,
    valueText: ref.id, extracted: false, conflictGroupId: "disputed", inConflict: true,
  }));
  const store: Partial<KnowledgeRepository> = {
    async search(query) { queries.push(query); return hits.map(passage => ({ passage, cursor: { id: passage.id, score: 1 } })); },
    async passage(_workspace, id) { return hits.find(hit => hit.id === id); },
    async searchPassageVersions(query) {
      queries.push(query);
      return {
        passages: hits.map(hit => ({ ...hit, revision: "archived" })),
        purgedResources: [file("secret-purged"), file("protected"), file("public-purged")],
      };
    },
    async listFacts(_workspace, where) { return facts.filter(f => !where?.sourceResource || f.sourceResource.id === where.sourceResource.id); },
    async getFact(_workspace, id) { return facts.find(fact => fact.id === id); },
    async getConflict() {
      return { id: "disputed", workspace: reader.workspace, factKey: "revenue", entityId: "sales", entityType: "Project",
        predicate: "revenue", status: "open", factIds: facts.map(fact => fact.id), overlapStart: 1, overlapEnd: null, createdAt: 1, updatedAt: 1 };
    },
    async publishedMappings() {
      return { version: 2, mappings: [
        { id: "org.Travel", kind: "type", source: "Policy", description: "Travel rules" },
        { id: "org.Sales", kind: "type", source: "Topic", topic: "Sales", description: "Sales" },
      ] };
    },
    async searchEntities(_workspace, refs) { return refs.map(resource => ({ resource, entityIds: [resource.id], entityTypes: ["Topic"] })); },
    async entities(_workspace, ids) { return ids.map(id => ({ id, type: "Topic", resource: file(id), passage: id, quote: id === "tax" ? "Tax" : "Sales" })); },
    async relationsOf(_workspace, ids) {
      return ids.includes("no-witness") ? [] : [{ id: "edge", from: "sales", to: ids[0], type: "about",
        sources: [{ origin: "module", resource: file(ids[0]), module: "drive" }] }];
    },
  };
  const repository = store as KnowledgeRepository;
  const off = async () => ({ has: (_module: string): boolean => false }) as ReadonlySet<string>;
  const bitemporal = createBitemporalKnowledge({
    store: repository, sources: types, off, now, authorization,
    events: createEvents({ outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }) }),
  });
  const index = knowledgeService(repository, types, () => Buffer.from("secret"), undefined,
    (id, context) => graph.require(id, context), undefined, now, () => bitemporal, authorization);
  const graph = knowledgeGraph({ store: repository, sources: types, visiblePassages: index.visible, ontology: ontologyOf([]), off, extractionTypes: off });
  return { index, bitemporal, calls, queries, authorization, repository };
}

test("live search shares settings within each response and rechecks distinct connections after reopening", async () => {
  const { port, queries } = passageSources();
  const type = "mail.message";
  const hits = Array.from({ length: 8 }, (_, i) => {
    const connection = i % 2 ? "work" : "personal";
    return { ...passage(file(String(i), type)), key: "body",
      places: [{ ...file("inbox", "mail.mailbox"), source: { connection, id: "inbox" } }] };
  });
  let blocked = "", reads = 0, moduleChecks = 0;
  const scopes: string[] = [];
  port.registerQuery(type, {
    module: "mail",
    async search() { return { hits }; },
    async get(_context, resource) { return hits[Number(resource.id)]; },
    async getMany(_context, refs) {
      reads++;
      blocked = "personal";
      return new Map(refs.map(ref => [ref.id, hits[Number(ref.resource.id)]]));
    },
  });
  const service = workspaceSearch(fixture([]).index, queries, () => Buffer.from("secret"),
    async () => { moduleChecks++; return new Set<string>(); },
    async (_workspace, _module, places) => {
      if (!places.length) return true;
      const connection = places[0].source!.connection;
      scopes.push(connection);
      return blocked !== connection;
    }, async () => []);
  const page = await service.search({ type, query: "Revenue" }, reader);
  assert.deepEqual(page.passages.map(hit => hit.resource.id), ["1", "3", "5", "7"]);
  assert.equal(reads, 1);
  assert.equal(moduleChecks, 3, "initial discovery and two groups of four");
  assert.deepEqual(scopes, ["personal", "work", "personal", "work", "personal", "work"]);
  blocked = "work";
  await assert.rejects(service.get(page.passages[0].id, reader), missing);
});

test("individual live reads recheck their place after each original arrives", async () => {
  const { port, queries } = passageSources();
  const type = "mail.message";
  const hits = ["1", "2"].map(id => ({ ...passage(file(id, type)), key: "body", places: [file("inbox", "mail.mailbox")] }));
  let opening = false, postChecks = 0;
  port.registerQuery(type, {
    module: "mail",
    async search() { return { hits }; },
    async getMany() { return undefined; },
    async get(_context, resource) {
      opening = true;
      return hits.find(hit => hit.resource.id === resource.id);
    },
  });
  const service = workspaceSearch(fixture([]).index, queries, () => Buffer.from("secret"),
    async () => new Set<string>(), async (_workspace, _module, places) => {
      if (opening && places.length) return ++postChecks === 1;
      return true;
    }, async () => []);
  const page = await service.search({ type, query: "Revenue" }, reader);
  assert.deepEqual(page.passages.map(hit => hit.resource.id), ["1"]);
  assert.equal(postChecks, 2);
});

test("only live pages without open conflicts can skip loading candidate facts", async t => {
  const { index, repository } = fixture([file("public")]);
  const input = { query: "revenue", ranking: "keyword" as const };
  let open = false;
  repository.listConflicts = async (workspace, filter) => {
    assert.equal(workspace, reader.workspace);
    assert.deepEqual(filter, { status: "open", limit: 1 });
    return open ? [(await repository.getConflict!(workspace, "disputed"))!] : [];
  };
  const facts = t.mock.fn(repository.listFacts!);
  repository.listFacts = facts;
  assert.equal((await index.search(input, reader)).passages.length, 1);
  assert.equal(facts.mock.callCount(), 0);
  assert.equal((await index.search({ ...input, asOf: 10 }, reader)).facts?.length, 1);
  assert.ok(facts.mock.callCount() > 0);
  facts.mock.resetCalls();
  open = true;
  await index.search(input, reader);
  assert.ok(facts.mock.callCount() > 0);
});

test("delegated searches check live labels on current, archived and missing versions and their facts", async () => {
  const { index, bitemporal, calls } = fixture([file("public"), file("secret")]);
  const input = { query: "revenue", ranking: "keyword" as const };
  const current = await index.search(input, agent);
  assert.deepEqual(current.passages.map(hit => hit.id), ["public"]);
  assert.equal(current.conflicts, undefined);
  await assert.rejects(index.get("secret", agent), missing);
  const history = await index.search({ ...input, asOf: 10 }, agent);
  assert.deepEqual(history.passages.map(hit => hit.id), ["public"]);
  assert.deepEqual(history.missingHistoricalVersions?.map(item => item.resource.id), ["public-purged"]);
  assert.deepEqual(history.facts?.map(fact => [fact.id, fact.inConflict, fact.conflictGroupId]), [["public", false, undefined]]);
  assert.equal(history.conflicts, undefined);
  assert.deepEqual((await bitemporal.listFacts({}, agent)).facts.map(fact => fact.id), ["public"]);
  assert.deepEqual(await bitemporal.factHistory({ factId: "secret" }, agent), { factKey: "", versions: [] });
  assert.ok(calls.every(call => !call.ref.startsWith("secret")));
  assert.equal((await index.get("secret", reader)).id, "secret");
});

test("a label added after candidate selection blocks final admission on both search paths", async t => {
  for (const query of [{ query: "revenue" }, { query: "revenue", knownAt: 20 }]) {
    const { index, calls, authorization } = fixture([file("public")]);
    let checked = false;
    t.mock.method(authorization!, "indexTokensFor", async (ref: ResourceRef) => {
      const labels = checked || ref.id !== "public" ? ["label:confidential"] : [];
      checked = true;
      return { allow: ["org:acme"], labels };
    });
    assert.deepEqual(await index.search(query, agent), { passages: [] });
    assert.deepEqual(calls.map(call => call.mode), ["candidate"]);
  }
});

test("a label-restricted caller gets no search disclosure when label policy is unavailable", async () => {
  const { index, calls } = fixture([file("public")], false);
  assert.deepEqual(await index.search({ query: "revenue", knownAt: 20 }, agent), { passages: [] });
  assert.deepEqual(calls, []);
});

test("mapped Policy filters reach historical queries, both admission checks, and the scope of competing facts", async () => {
  const { index, queries, calls } = fixture([file("current", "decisions.policy"), file("expired", "decisions.policy"), file("mention")]);
  const result = await index.search({ query: "revenue", knownAt: 20, entityType: "org.Travel" }, agent);
  assert.equal(queries[0].entityType, "Policy");
  assert.equal(queries[0].type, "decisions.policy");
  assert.deepEqual(calls.filter(call => call.ref === "current" && call.type === "Policy").map(call => call.mode), ["candidate", undefined]);
  assert.deepEqual(result.passages.map(hit => hit.id), ["current"]);
  assert.deepEqual(result.facts?.map(fact => [fact.id, fact.inConflict]), [["current", false]]);
  assert.equal(result.conflicts, undefined);
  assert.equal(result.missingHistoricalVersions, undefined);
});

test("organization types require published mappings, exact topics and a readable graph witness", async () => {
  const { index, queries } = fixture([file("sales"), file("tax"), file("no-witness")]);
  const input = { query: "revenue", ranking: "keyword" as const, entityType: "org.Sales" };
  for (const query of [input, { ...input, asOf: 10 }]) {
    const page = await index.search(query, reader);
    assert.deepEqual(page.passages.map(hit => hit.id), ["sales"]);
    assert.equal(queries.at(-1)?.entityType, "Topic");
  }
  const raw = await index.search({ ...input, entityType: "Topic" }, reader);
  assert.deepEqual(raw.passages.map(hit => hit.id), ["sales", "tax"], "a raw type also requires a visible witness");
  await assert.rejects(index.search({ ...input, entityType: "org.Unpublished" }, reader), missing);
});

test("hybrid search continues after an entirely overlapping top 500 without repeats", async () => {
  const rows = Array.from({ length: 507 }, (_, n) => {
    const id = String(n).padStart(4, "0");
    return { passage: passage(file(id)), cursor: { id, score: 1 } };
  });
  let rankings = 0;
  const store = { async search({ after, limit }: IndexQuery) {
    return rows.filter(hit => !after || hit.cursor.id > after.id).slice(0, limit);
  } } as KnowledgeRepository;
  const search = hybrid(store, { id: "fixture", async rank(query) { rankings++; return store.search(query); } });
  const query = { workspace: reader.workspace, words: ["revenue"], limit: 100 };
  const found: string[] = [];
  let after;
  for (;;) {
    const page = await search({ ...query, after });
    found.push(...page.map(hit => hit.passage.id));
    if (page.length < query.limit) break;
    after = page.at(-1)!.cursor;
  }
  assert.deepEqual(found, rows.map(hit => hit.passage.id));
  assert.equal(rankings, 1);
});
