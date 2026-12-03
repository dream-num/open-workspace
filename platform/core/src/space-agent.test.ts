import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";
import { MANAGED_DEFAULTS, managedSkip, spaceAgentCapabilities, spaceAgentEvents, spaceAgentViewSchema, type ManagedMessage, type SpaceAgentView } from "./space-agent.ts";

const ajv = new Ajv();
const managed: SpaceAgentView = { conversation: "s1", agent: { id: "svc-helper", name: "Helper" }, mode: "managed", duties: ["answer"], appointedBy: "ada", appointedAt: 1, revision: 2 };
const question: ManagedMessage = { author: "person" };
const hour = 3_600_000;

test("a space agent answers by itself only in managed mode with a duty turned on (CA1)", () => {
  assert.equal(managedSkip(managed, question, [], hour), undefined);
  assert.equal(managedSkip({ ...managed, mode: "mentioned" }, question, [], hour), "mode");
  assert.equal(managedSkip({ ...managed, duties: [] }, question, [], hour), "mode");
});

test("the rules keep a managed agent quiet before any model is asked (CA1)", () => {
  assert.equal(managedSkip(managed, { author: "agent" }, [], hour), "author", "it never answers itself or another agent");
  assert.equal(managedSkip(managed, { author: "app" }, [], hour), "author");
  assert.equal(managedSkip(managed, { ...question, encrypted: true }, [], hour), "encrypted");
  assert.equal(managedSkip(managed, { ...question, notice: true }, [], hour), "notice");
  assert.equal(managedSkip(managed, { ...question, edited: true }, [], hour), "edited");
  assert.equal(managedSkip(managed, { ...question, answered: true }, [], hour), "answered", "people answer first");
  assert.equal(managedSkip(managed, { ...question, mentionsAgent: true }, [], hour), "mentioned", "a mention is answered once, by the mention");
});

test("a managed agent gives at most the hour's answers in one space, and an hour later may again (CA1)", () => {
  const now = 10 * hour;
  const given = Array.from({ length: MANAGED_DEFAULTS.answersPerHour }, (_, index) => now - index * 60_000);
  assert.equal(managedSkip(managed, question, given, now), "rate");
  assert.equal(managedSkip(managed, question, given.slice(1), now), undefined);
  assert.equal(managedSkip(managed, question, given, now + hour), undefined);
  assert.equal(managedSkip(managed, question, given.slice(0, 2), now, { answersPerHour: 2 }), "rate", "the limit is a setting");
});

test("the view, the capabilities and the events are in their shapes", () => {
  const view = ajv.compile(spaceAgentViewSchema);
  assert.ok(view(managed), JSON.stringify(view.errors));
  assert.equal(view({ ...managed, mode: "autonomous" }), false);
  assert.equal(view({ ...managed, duties: ["moderate"] }), false, "a duty exists once a package adds it");
  for (const definition of Object.values(spaceAgentCapabilities)) {
    assert.match(definition.id, CAPABILITY_ID);
    assert.equal(definition.module, "chat");
    assert.doesNotThrow(() => ajv.compile(definition.input), definition.id);
    assert.doesNotThrow(() => ajv.compile(definition.output), definition.id);
  }
  const { appoint, change } = spaceAgentCapabilities;
  assert.ok(ajv.validate(appoint.input, { conversation: "s1", agent: "svc-helper" }));
  assert.equal(ajv.validate(appoint.input, { conversation: "s1", agent: "svc-helper", mode: "managed" }), false, "managed mode is turned on by its own act");
  assert.ok(ajv.validate(change.input, { conversation: "s1", revision: 2, mode: "managed", duties: ["answer"] }));
  assert.equal(ajv.validate(change.input, { conversation: "s1", mode: "managed" }), false, "a change names the revision read");
  for (const definition of spaceAgentEvents) {
    assert.match(definition.type, EVENT_TYPE);
    assert.doesNotThrow(() => ajv.compile(definition.data), definition.type);
  }
});
