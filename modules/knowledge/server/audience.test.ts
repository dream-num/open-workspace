import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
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
