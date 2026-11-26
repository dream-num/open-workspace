import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilityActTargets, selectCapabilityActs } from "./capability.ts";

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
