import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID, toolName } from "./capability.ts";
import { knowledgeCapabilities, knowledgePassageSchema, type KnowledgePassage, type PassageAnchor } from "./knowledge.ts";

const ajv = new Ajv();
const accepts = ajv.compile(knowledgePassageSchema);
const sample: KnowledgePassage = {
  id: "p1", resource: { workspace: "studio", type: "drive.file", id: "f1" },
  revision: "rev-3", anchor: { kind: "file" }, updatedAt: 123, language: "ja", text: "契約更新",
};

test("a passage identifies its source and exact revision and can point at each Office location and at a message", () => {
  const anchors: PassageAnchor[] = [{ kind: "file" }, { kind: "paragraph", start: 0, segmentId: "body" },
    { kind: "cell", sheetId: "sheet-2", row: 0, column: 7 }, { kind: "slide", slideId: "p1", elementId: "box" },
    { kind: "message", conversation: "c1" }, { kind: "message", conversation: "c1", thread: "m1" }];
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
  assert.equal(toolName(get.id), "knowledge_passage_get");
  for (const query of [search, get]) {
    assert.ok(CAPABILITY_ID.test(query.id));
    assert.deepEqual(query.channels, ["http", "mcp", "cli", "automation"]);
    assert.deepEqual(query.requires.scopes, ["read"]);
    assert.equal(query.effect, "none");
  }
  for (const other of ["knowledge.other", "drive.read", "knowledge.searching"]) assert.equal(CAPABILITY_ID.test(other), false);
  const request = ajv.compile(search.input);
  assert.ok(request({ query: "契約", limit: 100, place: sample.resource }));
  assert.ok(!request({ query: "", limit: 0 }));
  assert.ok(!request({ query: "terms", workspace: "other" }));
  assert.ok(!ajv.compile(get.input)({ id: "p1", as: "indexer" }));
  const page = ajv.compile(search.output);
  assert.ok(page({ passages: [sample], nextCursor: "opaque" }));
  assert.ok(!page({ passages: [sample], totalUnfiltered: 20 }));
});
