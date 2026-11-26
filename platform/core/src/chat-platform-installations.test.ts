import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_ID } from "./capability.ts";
import { chatPlatformCapabilities, chatPlatformEvents } from "./chat-platform-installations.ts";
import { EVENT_TYPE } from "./event.ts";
import { LIVE_TYPE_PATTERN } from "./live.ts";
import { EVENT_PATTERN } from "./subscription.ts";

test("AP8 publishes the specified case-sensitive names through the capability and event catalogs", () => {
  const capabilities = Object.values(chatPlatformCapabilities).map(entry => entry.id);
  assert.deepEqual(capabilities, ["identity.chatPlatform.list", "identity.chatPlatform.installation.create",
    "identity.chatPlatform.installation.update", "identity.chatPlatform.installation.list", "identity.chatPlatform.installation.remove"]);
  assert.ok(capabilities.every(id => CAPABILITY_ID.test(id)));
  assert.equal(CAPABILITY_ID.test("identity.chatPlatform.other"), false);

  const events = Object.values(chatPlatformEvents).map(event => event.type);
  assert.deepEqual(events, ["identity.chatPlatform.installation.changed", "identity.chatPlatform.mention.received"]);
  assert.ok(events.every(type => EVENT_TYPE.test(type)));
  assert.equal(EVENT_TYPE.test("identity.chatPlatform.mention.other"), false);
  for (const filter of [LIVE_TYPE_PATTERN, new RegExp(EVENT_PATTERN)]) {
    for (const name of [...events, "identity.chatPlatform.*", "identity.chatPlatform.mention.*"]) assert.ok(filter.test(name));
    assert.equal(filter.test("identity.otherPlatform.*"), false);
  }
});
