import assert from "node:assert/strict";
import { test } from "node:test";
import { actConditionKey, actConditionProblems, capabilityActTargets, selectCapabilityActs } from "./capability.ts";

test("each input selects its unconditional acts and every applicable conditional act", () => {
  const edit = { act: "edit", resource: "calendar.event" };
  const guests = { act: "change_guests", resource: "calendar.event", when: "guests" };
  const invite = { act: "send_invitation", resource: "calendar.invitation", when: "notify" };
  const acts = [edit, guests, invite];
  assert.deepEqual(selectCapabilityActs(undefined, {}), []);
  assert.deepEqual(selectCapabilityActs(acts, {}), [edit]);
  assert.deepEqual(selectCapabilityActs(acts, { guests: undefined, notify: true }), [edit, invite]);
  assert.deepEqual(selectCapabilityActs(acts, { guests: false, notify: true }), [edit, invite]);
  for (const value of [null, [], "", 0, ["guest"], true]) {
    assert.deepEqual(selectCapabilityActs(acts, { guests: value, notify: true }), [edit, guests, invite]);
  }
  assert.deepEqual(selectCapabilityActs([{ ...guests, when: "toString" }], {}), []);
});

test("each selected act gets the id from its own target", () => {
  const edit = { act: "edit", resource: "drive.file" };
  const create = { act: "create", resource: "drive.folder" };
  const read = { act: "read", resource: "drive.file" };
  const acts = [{ ...edit, target: "id", when: "name" }, { ...create, target: "folder", undo: "drive.file.trash" }, read];
  const input = { id: "file-1", folder: "folder-2", name: "Plans" };
  assert.deepEqual(capabilityActTargets(selectCapabilityActs(acts, input), input), [
    { ...edit, id: "file-1" }, { ...create, id: "folder-2" }, read,
  ]);
});

test("a missing, inherited, empty or non-string target value leaves the act without an id", () => {
  const create = { act: "create", resource: "drive.folder" };
  const acts = [{ ...create, target: "folder" }];
  for (const input of [{}, Object.create({ folder: "inherited" }), { folder: undefined }, { folder: "" }, { folder: null }, { folder: 42 }]) {
    assert.deepEqual(capabilityActTargets(acts, input), [create]);
  }
});

test("an entry with unless stands for the whole until the property names a part", () => {
  const conversation = { act: "read", resource: "chat.conversation", target: "conversation", unless: "thread" };
  const thread = { act: "read", resource: "chat.thread", target: "thread", when: "thread" };
  const acts = [conversation, thread];
  assert.deepEqual(selectCapabilityActs(acts, { conversation: "c" }), [conversation]);
  assert.deepEqual(selectCapabilityActs(acts, { conversation: "c", thread: false }), [conversation]);
  for (const value of ["root", null]) assert.deepEqual(selectCapabilityActs(acts, { conversation: "c", thread: value }), [thread]);
  // An empty string names no part, so it takes no act away; with when it still adds one, as #453 has it.
  assert.deepEqual(selectCapabilityActs(acts, { conversation: "c", thread: "" }), [conversation, thread]);
  assert.deepEqual(actConditionKey(conversation), "!thread");
  assert.deepEqual(actConditionKey(thread), "thread");
  const input = { type: "object", properties: { conversation: {}, thread: {} } };
  assert.deepEqual(actConditionProblems(acts, input), []);
  assert.deepEqual(actConditionProblems([{ ...conversation, unless: "missing" }], input), ['acts.unless "missing" must name a declared input property']);
  assert.equal(actConditionProblems([{ ...thread, unless: "thread" }], input).length, 1);
});
