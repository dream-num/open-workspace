import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Audiences } from "@open-workspace/server-core/audiences";
import type { ModelService } from "@open-workspace/server-core/models";
import { audienceAnswers } from "./audience.ts";

const ada: ExecutionContext = { workspace: "default", role: "member", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r1" };
const passage: KnowledgePassage = { id: "p1", revision: "rev-1", resource: { workspace: "default", type: "drive.file", id: "doc-1" }, anchor: { kind: "paragraph", start: 0 }, text: "Revenue was 4.2 million.", language: "en", updatedAt: 1 };

function fixture() {
  let touched = 0;
  const index = {
    async search() { touched++; return { passages: [passage] }; },
    async get() { touched++; return passage; },
  };
  const audiences = {
    register() {}, registerReader() {},
    async of(place: ResourceRef) { touched++; return { workspace: place.workspace, place: { type: place.type, id: place.id }, revision: "r1", principals: [{ id: "ada", role: "member" as const }] }; },
    async readable(_audience: unknown, resources: readonly ResourceRef[]) { touched++; return resources.map((resource) => ({ resource, readable: true })); },
  } as Audiences;
  const models = {
    async available() { touched++; return { state: "ready" as const }; },
    async generate() { touched++; return { output: { found: true, answer: "4.2 million", used: [1] } }; },
  } as unknown as ModelService;
  const available = async () => { touched++; };
  return { answers: audienceAnswers(index, audiences, models, available), touched: () => touched };
}

test("audienceAnswers rejects cross-workspace and external-source places on search and answer, including with explicit evidence", async () => {
  const crossWorkspace: ResourceRef = { workspace: "other", type: "rtc.call", id: "standup" };
  const externalSource: ResourceRef = { workspace: "default", type: "rtc.call", id: "standup", source: { connection: "ext-1", id: "room-1" } };
  const { answers, touched } = fixture();
  const invalid = (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input" && /belong to this organization/.test(error.message);

  await assert.rejects(() => answers.search({ query: "revenue" }, ada, crossWorkspace), invalid);
  await assert.rejects(() => answers.search({ query: "revenue" }, ada, externalSource), invalid);
  await assert.rejects(() => answers.answer({ question: "revenue?" }, ada, crossWorkspace), invalid);
  await assert.rejects(() => answers.answer({ question: "revenue?" }, ada, externalSource), invalid);
  await assert.rejects(() => answers.answer({ question: "revenue?", evidence: [{ id: passage.id, revision: passage.revision }] }, ada, crossWorkspace), invalid);
  await assert.rejects(() => answers.answer({ question: "revenue?", evidence: [{ id: passage.id, revision: passage.revision }] }, ada, externalSource), invalid);
  assert.equal(touched(), 0);
});

test("pinned private evidence never reaches a shared model even when both participants can open it", async () => {
  let sent = false;
  const index = {
    async search() { return { passages: [] }; },
    async get() { return { ...passage, resource: { ...passage.resource, type: "calendar.event" } }; },
    shareable: (hit: KnowledgePassage) => hit.resource.type !== "calendar.event",
  };
  const models = {
    async available() { return { state: "ready" }; },
    async generate() { sent = true; },
  } as unknown as ModelService;
  const audiences: Audiences = { register() {}, registerReader() {}, async of() { return undefined; }, async readable() { return []; } };
  const answers = audienceAnswers(index, audiences, models, async () => {});
  const query = { question: "Revenue?", evidence: [{ id: passage.id, revision: passage.revision }] };
  const rejected = (error: unknown) => isWorkspaceError(error) && error.code === "precondition_failed";
  await assert.rejects(answers.answerBetween!(query, ada, { ...ada, actor: { kind: "person", id: "bob", name: "Bob" } }), rejected);
  await assert.rejects(answers.answer(query, ada, { workspace: ada.workspace, type: "rtc.call", id: "meeting" }), rejected);
  assert.equal(sent, false);
});

test("shared expansion checks the seed, graph witnesses and final passages against the same audience", async () => {
  const hidden = { ...passage, id: "private" };
  const sibling = { ...passage, id: "sibling" };
  const witness = { ...passage.resource, id: "project" };
  let allowed = false;
  let changed = false;
  const index = {
    async search() { return { passages: [hidden, passage] }; },
    async get() { return passage; },
    async expand(_input: unknown, _ctx: ExecutionContext, seeds: KnowledgePassage[], common: (refs: ResourceRef[]) => Promise<Set<string>>) {
      assert.deepEqual(seeds, [passage]);
      const admitted = await common([witness]);
      return admitted.size ? [hidden, sibling] : [];
    },
  };
  const audiences: Audiences = {
    register() {}, registerReader() {},
    async of(place) { return { workspace: place.workspace, place: { type: "rtc.call", id: place.id },
      revision: changed ? "new" : "old", principals: [{ id: "ada", role: "member" }] }; },
    async readable(_audience, refs) {
      return refs.map(resource => ({ resource, readable: resource.id !== hidden.id && (resource.id !== witness.id || allowed) }));
    },
  };
  const answers = audienceAnswers(index, audiences, undefined, async () => {});
  const place = { workspace: "default", type: "rtc.call", id: "standup" };
  const search = () => answers.search({ query: "revenue", expandEntities: true }, ada, place);
  assert.deepEqual((await search()).passages, [passage]);
  allowed = true;
  assert.deepEqual((await search()).passages, [passage, sibling]);
  const read = audiences.readable;
  audiences.readable = async (...args) => {
    if (args[1].some(ref => ref.id === witness.id)) changed = true;
    return read(...args);
  };
  assert.deepEqual((await search()).passages, []);
});

test("searchBetween and answerBetween intersect reader and partner access and re-verify before returning (AGH-154, HAT-50)", async () => {
  const bob: ExecutionContext = { workspace: "default", role: "member", actor: { id: "bob", name: "Bob", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r2" };
  const secret: KnowledgePassage = { id: "p-secret", revision: "rev-1", resource: { workspace: "default", type: "drive.file", id: "doc-secret" }, anchor: { kind: "paragraph", start: 0 }, text: "Secret bonus is 99.", language: "en", updatedAt: 1 };
  const shared: KnowledgePassage = { id: "p-shared", revision: "rev-1", resource: { workspace: "default", type: "drive.file", id: "doc-shared" }, anchor: { kind: "paragraph", start: 0 }, text: "Public price is 12.", language: "en", updatedAt: 1 };
  let bobReads = new Set<string>(["p-shared"]);
  const index = {
    async search() { return { passages: [secret, shared] }; },
    async get(id: string, ctx: ExecutionContext) {
      if (ctx.actor.id === "bob" && !bobReads.has(id)) throw new WorkspaceError("forbidden", "forbidden");
      return id === "p-secret" ? secret : shared;
    },
    async visible(ctx: ExecutionContext, candidates: KnowledgePassage[]) {
      return new Set(candidates.filter((p) => ctx.actor.id === "ada" || bobReads.has(p.id)).map((p) => p.id));
    },
  };
  const audiences = { register() {}, registerReader() {}, async of() { return undefined; }, async readable() { return []; } } as Audiences;
  const models = {
    async available() { return { state: "ready" as const }; },
    async generate(req: { authorize?: () => Promise<void> }) {
      await req.authorize?.();
      return { output: { found: true, answer: "Price is 12.", used: [1] } };
    },
  } as unknown as ModelService;
  const answers = audienceAnswers(index, audiences, models, async () => {});

  // Search between Ada and Bob keeps only p-shared and marks p-secret as withheld.
  const found = await answers.searchBetween!({ query: "price" }, ada, bob);
  assert.deepEqual(found.passages.map((p) => p.id), ["p-shared"]);
  assert.equal(found.withheld, true);

  // Answer between Ada and Bob answers from p-shared only.
  const answered = await answers.answerBetween!({ question: "What is the price?" }, ada, bob);
  assert.equal(answered.found, true);
  assert.equal(answered.answer, "Price is 12.");
  assert.deepEqual(answered.sources.map((p) => p.id), ["p-shared"]);

  // If Bob loses access mid-answer, answerBetween withholds.
  const revokingModels = {
    async available() { return { state: "ready" as const }; },
    async generate(req: { authorize?: () => Promise<void> }) {
      await req.authorize?.();
      bobReads = new Set();
      return { output: { found: true, answer: "Price is 12.", used: [1] } };
    },
  } as unknown as ModelService;
  const answers2 = audienceAnswers(index, audiences, revokingModels, async () => {});
  const revoked = await answers2.answerBetween!({ question: "What is the price?" }, ada, bob);
  assert.equal(revoked.found, false);
  assert.equal(revoked.withheld, true);
  assert.deepEqual(revoked.sources, []);
});
