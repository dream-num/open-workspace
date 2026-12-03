import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";
import { MANAGED_DEFAULTS, managedSkip, spaceAgentCapabilities, spaceAgentEvents, spaceAgentViewSchema, type ManagedMessage, type SpaceAgentView } from "./space-agent.ts";

const ajv = new Ajv();
const managed: SpaceAgentView = {
  conversation: "s1", agent: { kind: "personal", id: "agent-ada", name: "Mochi", person: "ada" }, mode: "managed", duties: ["answering"], sources: [],
  appointedBy: "ada", appointedAt: 1, revision: 2,
};
const question: ManagedMessage = { author: "person" };
const hour = 3_600_000;

test("a space agent acts by itself only in managed mode with a duty turned on (AGH-202)", () => {
  assert.equal(managedSkip(managed, question, [], hour), undefined);
  assert.equal(managedSkip({ ...managed, mode: "mentioned" }, question, [], hour), "mode");
  assert.equal(managedSkip({ ...managed, duties: [] }, question, [], hour), "mode");
});

test("the rules keep a managed agent quiet before any model is asked (AGH-027, AGH-212, AGH-306)", () => {
  assert.equal(managedSkip(managed, { author: "agent" }, [], hour), "author", "agents do not set each other off");
  assert.equal(managedSkip(managed, { author: "app" }, [], hour), "author");
  assert.equal(managedSkip(managed, { ...question, encrypted: true }, [], hour), "encrypted");
  assert.equal(managedSkip(managed, { ...question, notice: true }, [], hour), "notice");
  assert.equal(managedSkip(managed, { ...question, edited: true }, [], hour), "edited");
  assert.equal(managedSkip(managed, { ...question, mentionsAgent: true }, [], hour), "mentioned", "a mention is acted on once, by the mention");
  assert.equal(managedSkip(managed, { ...question, addressed: true }, [], hour), "addressed", "a question to a named person is theirs");
  assert.equal(managedSkip(managed, { ...question, declined: true }, [], hour), "declined");
  assert.equal(managedSkip(managed, { ...question, answered: true }, [], hour), "answered", "people answer first");
  assert.equal(managedSkip(managed, { ...question, repliesInThread: 1 }, [], hour), "thread", "one unprompted reply until a person writes again");
});

test("a managed agent posts at most six unprompted messages an hour and thirty a day in one space (AGH-032)", () => {
  const now = 100 * hour;
  const lastHour = Array.from({ length: MANAGED_DEFAULTS.perHour }, (_, index) => now - index * 60_000);
  assert.equal(managedSkip(managed, question, lastHour, now), "hour");
  assert.equal(managedSkip(managed, question, lastHour.slice(1), now), undefined);
  assert.equal(managedSkip(managed, question, lastHour, now + hour), undefined);
  const lastDay = Array.from({ length: MANAGED_DEFAULTS.perDay }, (_, index) => now - 2 * hour - index * 30 * 60_000);
  assert.equal(managedSkip(managed, question, lastDay, now), "day");
  assert.equal(managedSkip(managed, question, lastHour.slice(0, 2), now, { perHour: 2, perDay: 30, perThread: 1 }), "hour", "the limits are settings");
  assert.equal(MANAGED_DEFAULTS.waitSeconds, 120);
});

test("the view, the capabilities and the events are in their shapes", () => {
  const view = ajv.compile(spaceAgentViewSchema);
  assert.ok(view(managed), JSON.stringify(view.errors));
  assert.ok(view({ ...managed, agent: { kind: "organization", id: "svc-helper", name: "Helper" }, sources: [{ type: "drive.folder", id: "f1", unreadableBy: 2 }], tone: "Brief and kind." }));
  assert.equal(view({ ...managed, mode: "autonomous" }), false);
  assert.equal(view({ ...managed, duties: ["moderating"] }), false);
  assert.equal(view({ ...managed, sources: [{ type: "mail.mailbox", id: "m" }] }), false, "a mailbox is no source of a space");
  for (const definition of Object.values(spaceAgentCapabilities)) {
    assert.match(definition.id, CAPABILITY_ID);
    assert.equal(definition.module, "chat");
    assert.doesNotThrow(() => ajv.compile(definition.input), definition.id);
    assert.doesNotThrow(() => ajv.compile(definition.output), definition.id);
  }
  const { appoint, mode, update } = spaceAgentCapabilities;
  assert.ok(ajv.validate(appoint.input, { conversation: "s1" }), "one's own agent needs no naming");
  assert.ok(ajv.validate(appoint.input, { conversation: "s1", agent: "svc-helper", duration: "P30D", duties: ["answering", "summaries"] }));
  assert.equal(ajv.validate(appoint.input, { conversation: "s1", mode: "managed" }), false, "managed mode is turned on by its own act");
  assert.ok(ajv.validate(mode.input, { conversation: "s1", mode: "managed" }));
  assert.equal(ajv.validate(update.input, { conversation: "s1", duties: [] }), false, "a change names the revision read");
  assert.deepEqual(Object.values(spaceAgentCapabilities).map((definition) => definition.id), ["chat.agent.appoint", "chat.agent.get", "chat.agent.update", "chat.agent.mode.set", "chat.agent.stop"]);
  for (const definition of spaceAgentEvents) {
    assert.match(definition.type, EVENT_TYPE);
    assert.doesNotThrow(() => ajv.compile(definition.data), definition.type);
  }
  assert.deepEqual(spaceAgentEvents.map((definition) => definition.type), ["chat.agent.appointed", "chat.agent.updated", "chat.agent.mode.changed", "chat.agent.stopped"]);
});
