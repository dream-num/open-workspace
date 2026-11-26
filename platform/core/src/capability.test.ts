import assert from "node:assert/strict";
import { test } from "node:test";
import { selectCapabilityActs } from "./capability.ts";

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
