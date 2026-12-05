import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { KnowledgeDeclaration } from "@open-workspace/core/ontology";
import { entityOf, ontologyOf } from "./ontology.ts";

const chat: KnowledgeDeclaration = {
  types: [{ id: "chat.Space", description: "A conversation with a name that people join.", kindOf: "Conversation" }],
  relations: [{ id: "chat.pinnedIn", description: "The first is pinned in the second.", from: ["Message"], to: ["Conversation"] }],
  facts: [{
    event: "chat.message.created", source: { resource: "chat.message", id: "message" }, when: { field: "kind", notIn: ["notice"] },
    relations: [
      { type: "authorOf", from: { actor: true }, to: { type: "Message", resource: "chat.message", id: "message" } },
      { type: "partOf", from: { type: "Message", resource: "chat.message", id: "message" }, to: { type: "chat.Space", resource: "chat.conversation", id: "conversation" } },
      { type: "mentions", from: { type: "Message", resource: "chat.message", id: "message" }, to: { type: "Person", principal: "mentioned" } },
    ],
  }],
};
const files: KnowledgeDeclaration = { facts: [{
  event: "files.file.created", source: { resource: "drive.file", id: "id" }, when: { field: "kind", in: ["doc"] },
  relations: [{ type: "authorOf", from: { actor: true }, to: { type: "Document", resource: "drive.file", id: "id" } }],
}] };
const ontology = ontologyOf([{ id: "chat", knowledge: chat }, { id: "files", knowledge: files }, { id: "admin" }]);
const event = (type: string, data: object, change: Partial<EventEnvelope> = {}): EventEnvelope => ({
  specversion: "1.0", id: "e1", source: "/workspaces/studio/modules/chat", type, time: "2026-11-24T00:00:00Z", datacontenttype: "application/json", data,
  typeversion: 1, workspace: "studio", module: type.split(".")[0], actorid: "ada", actorkind: "person", requestid: "r1", correlationid: "r1", ...change,
});

test("an event states the facts its module declared, each taken from the resource the declaration names", () => {
  const [stated, ...others] = ontology.facts(event("chat.message.created", { message: "m1", conversation: "c1", mentioned: "grace", kind: "text" }));
  assert.deepEqual(others, []);
  assert.deepEqual(stated.resource, { workspace: "studio", type: "chat.message", id: "m1" });
  const message = entityOf("studio", "Message", { resource: stated.resource });
  assert.deepEqual(stated.facts.map(fact => [fact.type, fact.from, fact.to, fact.module, fact.origin]), [
    ["authorOf", entityOf("studio", "Person", { principal: "ada" }), message, "chat", "module"],
    ["partOf", message, entityOf("studio", "chat.Space", { resource: { workspace: "studio", type: "chat.conversation", id: "c1" } }), "chat", "module"],
    ["mentions", message, entityOf("studio", "Person", { principal: "grace" }), "chat", "module"],
  ]);
  // The same thing is the same entity whoever states it, in one organization and not across two; a relation likewise.
  const again = ontology.facts(event("chat.message.created", { message: "m1", conversation: "c1", kind: "text" }, { id: "e2", actorid: "ada" }))[0];
  assert.deepEqual(again.facts.map(fact => fact.id), stated.facts.slice(0, 2).map(fact => fact.id));
  assert.notEqual(entityOf("other", "Person", { principal: "ada" }).id, entityOf("studio", "Person", { principal: "ada" }).id);
  assert.notEqual(entityOf("studio", "Agent", { principal: "ada" }).id, entityOf("studio", "Person", { principal: "ada" }).id);
  assert.equal(new Set(stated.facts.map(fact => fact.id)).size, 3);
});

test("an agent's event names an agent, the workspace's own names nobody, and a condition or a missing id states nothing", () => {
  const data = { message: "m1", conversation: "c1", kind: "text" };
  const byAgent = ontology.facts(event("chat.message.created", data, { actorkind: "agent", actorid: "bot" }))[0];
  assert.deepEqual(byAgent.facts[0].from, entityOf("studio", "Agent", { principal: "bot" }));
  assert.deepEqual(ontology.facts(event("chat.message.created", data, { actorkind: "system", actorid: "system" }))[0].facts.map(fact => fact.type), ["partOf"]);
  assert.deepEqual(ontology.facts(event("chat.message.created", { ...data, kind: "notice" })), []);
  assert.deepEqual(ontology.facts(event("chat.message.created", { conversation: "c1" })), []);
  assert.deepEqual(ontology.facts(event("chat.message.created", { ...data, message: { id: "m1" } })), []);
  assert.deepEqual(ontology.facts(event("files.file.created", { id: "f1", kind: "folder" })), []);
  assert.deepEqual(ontology.facts(event("files.file.created", { id: "f1" })), []);
  assert.equal(ontology.facts(event("files.file.created", { id: "f1", kind: "doc" }))[0].facts.length, 1);
  // An event of that type published by another module states nothing: the declaration is the publisher's.
  assert.deepEqual(ontology.facts(event("chat.message.created", data, { module: "mail" })), []);
  assert.deepEqual(ontology.facts(event("chat.message.edited", data)), []);
  assert.deepEqual([ontology.feeds("chat.message.created"), ontology.feeds("chat.message.edited")], [true, false]);
  assert.deepEqual(ontology.sourceTypes().sort(), ["chat.message", "drive.file"]);
});

test("the ontology described is the core's and that of the modules an organization has on (KNO-011)", () => {
  const all = ontology.describe(new Set());
  assert.deepEqual(all.types.filter(type => type.module !== "core").map(type => [type.id, type.module, type.kindOf, type.resources]), [["chat.Space", "chat", "Conversation", ["chat.conversation"]]]);
  assert.deepEqual(all.types.find(type => type.id === "Message")?.resources, ["chat.message"]);
  assert.deepEqual(all.types.find(type => type.id === "Document")?.resources, ["drive.file"]);
  assert.deepEqual(all.types.find(type => type.id === "Person"), {
    id: "Person", module: "core", moduleDisplay: { name: "Core", translations: { "zh-CN": "核心" } },
    description: "A person: a member or a guest of the organization, or someone it writes to.", sameAs: "https://schema.org/Person",
    properties: [{ id: "name", description: "What it is called, as its source shows it to the reader.", sameAs: "https://schema.org/name" }], resources: [],
  });
  assert.deepEqual(all.relations.find(relation => relation.id === "authorOf")?.events, ["chat.message.created", "files.file.created"]);
  assert.deepEqual(all.relations.find(relation => relation.id === "chat.pinnedIn"), {
    id: "chat.pinnedIn", module: "chat", description: "The first is pinned in the second.", from: ["Message"], to: ["Conversation"], events: [],
  });
  const withoutChat = ontology.describe(new Set(["chat"]));
  assert.equal(withoutChat.types.some(type => type.module === "chat"), false);
  assert.deepEqual(withoutChat.types.find(type => type.id === "Message")?.resources, []);
  assert.deepEqual(withoutChat.relations.find(relation => relation.id === "authorOf")?.events, ["files.file.created"]);
  assert.equal(withoutChat.relations.some(relation => relation.id === "chat.pinnedIn"), false);
  assert.equal(withoutChat.types.filter(type => type.module === "core").length, all.types.filter(type => type.module === "core").length);
});
