import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID, toolName } from "./capability.ts";
import { knowledgeAnswerUse, knowledgeCapabilities, knowledgeEntitySchema, knowledgeGraphCapabilities, knowledgeNotebookCapabilities, knowledgePassageSchema, knowledgeRelationSchema, type KnowledgeEntity, type KnowledgePassage, type KnowledgeRelation, type PassageAnchor } from "./knowledge.ts";

const ajv = new Ajv();
const accepts = ajv.compile(knowledgePassageSchema);
const sample: KnowledgePassage = {
  id: "p1", resource: { workspace: "studio", type: "drive.file", id: "f1" },
  revision: "rev-3", anchor: { kind: "file" }, updatedAt: 123, language: "ja", text: "契約更新",
};

test("a passage identifies its source and exact revision and can point at each Office location and at a message", () => {
  const anchors: PassageAnchor[] = [{ kind: "file" }, { kind: "paragraph", start: 0, segmentId: "body" },
    { kind: "paragraph", start: 12, quote: { exact: "契約更新", prefix: "来期の", suffix: "について" } },
    { kind: "cell", sheetId: "sheet-2", row: 0, column: 7, quote: { exact: "42" } },
    { kind: "slide", slideId: "p1", elementId: "box" },
    { kind: "message", conversation: "c1" }, { kind: "message", conversation: "c1", thread: "m1" },
    { kind: "mailPart", mailboxId: "mb1", messageId: "m1", mimePart: "1", startOffset: 0, quote: { exact: "Approved" } },
    { kind: "transcriptSegment", callId: "call-1", transcriptRevision: "rev-1", segmentId: "s1", startMs: 0, endMs: 5000 },
    { kind: "calendarEvent", calendarId: "cal-1", eventId: "e1", occurrence: "2026-12-08T09:00:00Z" },
    { kind: "task", listId: "list-1", taskId: "task-1" },
    { kind: "outsideRecord", connectionId: "conn-1", recordId: "opp-1", field: "stage" },
    { kind: "decision", decisionId: "dec-1", optionId: "opt-1", version: 1 }];
  for (const anchor of anchors) assert.ok(accepts({ ...sample, anchor }));
  for (const anchor of [{ kind: "paragraph", start: -1 }, { kind: "cell", sheetId: "x", row: 1.5, column: 0 },
    { kind: "slide" }, { kind: "message" }, { kind: "message", conversation: "c1", text: "hello" }, { kind: "file", href: "https://example.com" }]) assert.equal(accepts({ ...sample, anchor }), false);
  for (const omitted of ["resource", "revision", "anchor", "language", "text", "updatedAt"]) {
    assert.equal(accepts(Object.fromEntries(Object.entries(sample).filter(([key]) => key !== omitted))), false, omitted);
  }
});

test("the published knowledge queries have stable MCP names, read scope and closed, paginated schemas", () => {
  const { search, get } = knowledgeCapabilities;
  assert.equal(toolName(search.id), "knowledge_search");
  assert.deepEqual(search.acts, [
    { act: "search", resource: "knowledge.source", reaches: ["outside"] },
    { act: "spend", resource: "models.use" },
  ]);
  assert.equal(toolName(get.id), "knowledge_passage_get");
  for (const query of [search, get]) {
    assert.ok(CAPABILITY_ID.test(query.id));
    assert.deepEqual(query.channels, ["http", "mcp", "cli", "automation"]);
    assert.deepEqual(query.requires.scopes, ["read"]);
    assert.equal(query.effect, "none");
  }
  for (const other of ["knowledge.other", "drive.read", "knowledge.searching"]) assert.equal(CAPABILITY_ID.test(other), false);
  const request = ajv.compile(search.input);
  assert.ok(request({ query: "契約", limit: 100, place: sample.resource, entity: "e1" }));
  assert.ok(!request({ query: "", limit: 0 }));
  assert.ok(!request({ query: "terms", workspace: "other" }));
  assert.ok(!ajv.compile(get.input)({ id: "p1", as: "indexer" }));
  const page = ajv.compile(search.output);
  assert.ok(page({ passages: [sample], nextCursor: "opaque" }));
  assert.ok(!page({ passages: [sample], totalUnfiltered: 20 }));
});

test("the graph's queries read only, on every channel, with closed schemas and no choice of shapes at the top of an input", () => {
  const { describe, entity, search, related, answer } = knowledgeGraphCapabilities;
  assert.deepEqual([describe, entity, search, related, answer].map(query => toolName(query.id)),
    ["knowledge_ontology_describe", "knowledge_entity_get", "knowledge_entity_search", "knowledge_entity_related", "knowledge_answer"]);
  for (const query of [describe, entity, search, related, answer]) {
    assert.ok(CAPABILITY_ID.test(query.id), query.id);
    assert.deepEqual([query.kind, query.effect, query.idempotent], ["query", "none", true]);
    assert.deepEqual(query.channels, ["http", "mcp", "cli", "automation"]);
    assert.deepEqual(query.requires.scopes, ["read"]);
    for (const keyword of ["oneOf", "anyOf", "allOf"]) assert.equal(keyword in query.input, false, query.id);
    assert.equal(ajv.compile(query.input)({ workspace: "other" }), false, query.id);
  }
  // Only the answer leaves the workspace, for the model the organization chose.
  assert.deepEqual([describe, entity, search, related, answer].map(query => query.openWorld), [false, false, false, false, true]);
  assert.equal(knowledgeAnswerUse, "knowledge.answer");
  assert.deepEqual(answer.acts, [
    { act: "read", resource: "knowledge.summary", reaches: ["outside"] },
    { act: "spend", resource: "models.use" },
  ]);
  assert.deepEqual(search.acts, [{ act: "search", resource: "knowledge.entity" }]);
  assert.equal(CAPABILITY_ID.test("knowledge.answers"), false);

  const source = { resource: sample.resource, origin: "module" as const, passage: { id: "p1", anchor: { kind: "file" as const } } };
  const document: KnowledgeEntity = { id: "e1", type: "Document", name: "Contract", resource: sample.resource, sources: [source] };
  const person: KnowledgeEntity = { id: "e2", type: "Person", principal: "ada", sources: [{ resource: sample.resource, origin: "module" }] };
  const wrote: KnowledgeRelation = { id: "r1", type: "authorOf", from: "e2", to: "e1", sources: [source] };
  const isEntity = ajv.compile(knowledgeEntitySchema), isRelation = ajv.compile(knowledgeRelationSchema);
  assert.ok(isEntity(document) && isEntity(person) && isRelation(wrote));
  assert.equal(isEntity({ ...document, hiddenSources: 3 }), false);
  assert.equal(isRelation({ ...wrote, sources: [{ ...source, origin: "guess" }] }), false);
  const reference = ajv.compile(related.input);
  assert.ok(reference({ id: "e1", depth: 3, relations: ["authorOf"], limit: 200 }));
  assert.ok(reference({ type: "Person", principal: "ada" }));
  assert.equal(reference({ id: "e1", depth: 4 }), false);
  assert.ok(ajv.compile(related.output)({ entity: document, relations: [wrote], entities: [person] }));
  assert.equal(ajv.compile(related.output)({ entity: document, relations: [wrote], entities: [person], total: 9 }), false);
  assert.ok(ajv.compile(answer.output)({ found: false, sources: [] }));
  assert.ok(ajv.compile(answer.output)({ found: true, answer: "Yes.", sources: [sample] }));
  assert.equal(ajv.compile(answer.input)({ question: "" }), false);
});

test("research notebook capabilities declare valid IDs, closed flat schemas, and all four channels (KNO-BP-002 to KNO-BP-004)", () => {
  const all = Object.values(knowledgeNotebookCapabilities);
  assert.deepEqual(all.map(entry => toolName(entry.id)), [
    "knowledge_notebook_list", "knowledge_notebook_get", "knowledge_notebook_create",
    "knowledge_notebook_update", "knowledge_notebook_delete", "knowledge_notebook_source_add",
    "knowledge_notebook_source_remove", "knowledge_notebook_ask", "knowledge_notebook_brief",
  ]);
  for (const cap of all) {
    assert.ok(CAPABILITY_ID.test(cap.id), cap.id);
    assert.deepEqual(cap.channels, ["http", "mcp", "cli", "automation"]);
    assert.ok(cap.description.length >= 80, cap.id);
    for (const keyword of ["oneOf", "anyOf", "allOf"]) assert.equal(keyword in cap.input, false, cap.id);
  }
  assert.ok(ajv.compile(knowledgeNotebookCapabilities.create.input)({ title: "Q4 Research", description: "Renewal analysis" }));
  assert.equal(ajv.compile(knowledgeNotebookCapabilities.create.input)({ title: "" }), false);
  assert.ok(ajv.compile(knowledgeNotebookCapabilities.addSource.input)({ notebookId: "nb-1", kind: "note", title: "Scratch", content: "Facts" }));
  assert.ok(ajv.compile(knowledgeNotebookCapabilities.ask.input)({ notebookId: "nb-1", question: "What changed?", sourceIds: ["s1"] }));
  assert.ok(ajv.compile(knowledgeNotebookCapabilities.brief.input)({ notebookId: "nb-1", kind: "study_guide" }));
  assert.equal(ajv.compile(knowledgeNotebookCapabilities.brief.input)({ notebookId: "nb-1", kind: "poem" }), false);
});
