import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventDefinition } from "./event.ts";
import { coreRelations, coreTypes, declarationProblems, typeFits, type KnowledgeDeclaration, type OntologyType } from "./ontology.ts";

const event = (type: string, properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description: "Something happened in the minutes of a meeting.", data: { type: "object", properties } });
const events = [event("minutes.decision.recorded", { decision: { type: "string" }, meeting: { type: "string" }, by: { type: "string" }, kind: { type: "string" } })];
const good: KnowledgeDeclaration = {
  types: [{ id: "minutes.Agenda", description: "What a meeting set out to cover.", kindOf: "Document" }],
  relations: [{ id: "minutes.recordedIn", description: "The first was written down in the second.", from: ["Decision"], to: ["minutes.Agenda", "Meeting"] }],
  facts: [{
    event: "minutes.decision.recorded", source: { resource: "minutes.decision", id: "decision" }, when: { field: "kind", in: ["final"] },
    relations: [
      { type: "authorOf", from: { actor: true }, to: { type: "Decision", resource: "minutes.decision", id: "decision" } },
      { type: "decidedIn", from: { type: "Decision", resource: "minutes.decision", id: "decision" }, to: { type: "Meeting", resource: "meet.meeting", id: "meeting" } },
      { type: "minutes.recordedIn", from: { type: "Decision", resource: "minutes.decision", id: "decision" }, to: { type: "minutes.Agenda", resource: "minutes.agenda", id: "meeting" } },
      { type: "owns", from: { type: "Person", principal: "by" }, to: { type: "Decision", resource: "minutes.decision", id: "decision" } },
    ],
  }],
};

test("the core ontology names the types and relations of the requirements, each with its meaning, mapped to schema.org where it has them (KNO-010)", () => {
  assert.deepEqual(coreTypes.map(type => type.id), ["Person", "Group", "Organization", "Agent", "Document", "Folder", "Drive", "Site", "Conversation", "Message", "Mail",
    "Meeting", "Event", "Todo", "ActionItem", "Decision", "Project", "Customer", "Topic", "Policy"]);
  assert.deepEqual(coreRelations.map(relation => relation.id), ["memberOf", "authorOf", "mentions", "about", "decidedIn", "owns", "assignedTo", "partOf", "followsFrom", "appliesTo", "supersedes"]);
  for (const entry of [...coreTypes, ...coreRelations]) assert.ok(entry.description.length > 15, entry.id);
  for (const type of coreTypes) assert.ok(type.properties?.some(property => property.id === "name"), type.id);
  assert.deepEqual(coreTypes.filter(type => type.properties?.some(property => property.id === "due")).map(type => type.id), ["Todo", "ActionItem"]);
  assert.equal(coreTypes.find(type => type.id === "Mail")?.sameAs, "https://schema.org/EmailMessage");
  assert.equal(coreRelations.find(relation => relation.id === "partOf")?.sameAs, "https://schema.org/isPartOf");
  assert.equal(coreRelations.find(relation => relation.id === "authorOf")?.inverseOf, "https://schema.org/author");
  const known = new Set(coreTypes.map(type => type.id));
  for (const relation of coreRelations) for (const end of [...relation.from ?? [], ...relation.to ?? []]) assert.ok(known.has(end), relation.id + " " + end);
  assert.deepEqual(declarationProblems("core", {}, []), []);
});

test("a type stands where the type it is a kind of may, and a circle of kinds ends", () => {
  const types = new Map<string, OntologyType>([...coreTypes, { id: "a.Memo", description: "A memo.", kindOf: "Document" }, { id: "a.Loop", description: "A loop.", kindOf: "a.Loop" }].map(type => [type.id, type]));
  assert.equal(typeFits("a.Memo", ["Document"], types), true);
  assert.equal(typeFits("a.Memo", ["Message"], types), false);
  assert.equal(typeFits("a.Memo", undefined, types), true);
  assert.equal(typeFits("a.Loop", ["Document"], types), false);
});

test("a module's declaration is accepted with types and relations of its own and facts its events state (KNO-011)", () => {
  assert.deepEqual(declarationProblems("minutes", good, events), []);
});

test("a declaration is refused for each rule it breaks, with the module and the reason", () => {
  const broken = (change: Partial<KnowledgeDeclaration>, pattern: RegExp, declared = events) => {
    const problems = declarationProblems("minutes", { ...good, ...change }, declared);
    assert.ok(problems.some(problem => problem.startsWith("minutes: ") && pattern.test(problem)), pattern + " in " + JSON.stringify(problems));
  };
  const fact = good.facts![0];
  const decision = { type: "Decision", resource: "minutes.decision", id: "decision" };
  broken({ types: [{ id: "Agenda", description: "An agenda." }] }, /type Agenda is not minutes\.<Name>/);
  broken({ types: [{ id: "chat.Agenda", description: "An agenda." }] }, /not minutes\.<Name>/);
  broken({ types: [good.types![0], good.types![0]] }, /minutes\.Agenda is declared twice/);
  broken({ types: [{ id: "minutes.Agenda", description: " " }] }, /says what it is/);
  broken({ types: [{ id: "minutes.Agenda", description: "An agenda.", kindOf: "chat.Space" }] }, /kind of chat\.Space/);
  broken({ relations: [{ id: "recordedIn", description: "Written down in." }] }, /not minutes\.<name>/);
  broken({ relations: [{ id: "minutes.recordedIn", description: "Written down in.", to: ["Minutes"] }] }, /links Minutes/);
  broken({}, /event the module does not declare/, []);
  broken({ facts: [{ ...fact, source: { resource: "decision", id: "decision" } }] }, /source's resource type/);
  broken({ facts: [{ ...fact, source: { resource: "minutes.decision", id: "id" } }] }, /source's id from id, which is not a field/);
  broken({ facts: [{ ...fact, when: { field: "state", in: ["final"] } }] }, /condition from state/);
  broken({ facts: [{ ...fact, when: { field: "kind" } }] }, /either in or notIn/);
  broken({ facts: [{ ...fact, when: { field: "kind", in: ["a"], notIn: ["b"] } }] }, /either in or notIn/);
  broken({ facts: [{ ...fact, relations: [] }] }, /states no relation/);
  broken({ facts: [{ ...fact, relations: [{ type: "chat.pinned", from: decision, to: decision }] }] }, /states chat\.pinned/);
  broken({ facts: [{ ...fact, relations: [{ type: "about", from: decision, to: { type: "chat.Space", resource: "chat.conversation", id: "meeting" } }] }] }, /names chat\.Space/);
  broken({ facts: [{ ...fact, relations: [{ type: "about", from: decision, to: { type: "Person", principal: "owner" } }] }] }, /principal's id from owner/);
  broken({ facts: [{ ...fact, relations: [{ type: "about", from: decision, to: { type: "Meeting", principal: "by" } }] }] }, /names a Meeting by a principal's id/);
  broken({ facts: [{ ...fact, relations: [{ type: "about", from: decision, to: { type: "Person", resource: "identity.user", id: "by" } }] }] }, /names a Person as a resource/);
  broken({ facts: [{ ...fact, relations: [{ type: "assignedTo", from: { actor: true }, to: { type: "Person", principal: "by" } }] }] }, /assignedTo from a Person or Agent/);
  broken({ facts: [{ ...fact, relations: [{ type: "decidedIn", from: decision, to: { type: "Project", resource: "minutes.project", id: "meeting" } }] }] }, /decidedIn to a Project/);
});
