import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_ID } from "./capability.ts";
import { chatPlatformCapabilities, chatPlatformEvents } from "./chat-platform-installations.ts";
import { EVENT_TYPE } from "./event.ts";

test("AP8 publishes the platform administration names through the capability and event catalogs", () => {
  const capabilities = Object.values(chatPlatformCapabilities).map(entry => entry.id);
  assert.deepEqual(capabilities, ["identity.platform.list", "identity.platform.installation.create",
    "identity.platform.installation.update", "identity.platform.installation.list", "identity.platform.installation.remove"]);
  assert.ok(capabilities.every(id => CAPABILITY_ID.test(id)));

  const events = Object.values(chatPlatformEvents).map(event => event.type);
  assert.deepEqual(events, ["identity.platform.installation.changed", "identity.platform.mention.received"]);
  assert.ok(events.every(type => EVENT_TYPE.test(type)));
});
