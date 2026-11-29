import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_ID } from "./capability.ts";
import { chatPlatformCapabilities, chatPlatformEvents, platformLinkCapabilities, platformLinkEvents } from "./chat-platform-installations.ts";
import { EVENT_TYPE } from "./event.ts";

test("AP8 publishes the platform administration names through the capability and event catalogs", () => {
  const capabilities = Object.values(chatPlatformCapabilities).map(entry => entry.id);
  assert.deepEqual(capabilities, ["identity.platform.list", "identity.platform.installation.create",
    "identity.platform.installation.update", "identity.platform.installation.list", "identity.platform.installation.remove"]);
  assert.ok(capabilities.every(id => CAPABILITY_ID.test(id)));

  const events = Object.values(chatPlatformEvents).map(event => event.type);
  assert.deepEqual(events, ["identity.platform.installation.changed", "identity.platform.connection.changed",
    "identity.platform.privatechannel.received", "identity.platform.ownmention.received", "identity.platform.mention.received"]);
  assert.ok(events.every(type => EVENT_TYPE.test(type)));

  const receipt = chatPlatformEvents.privateMessage.data;
  assert.deepEqual(Object.keys(receipt.properties), ["installation", "delivery"]);
  assert.deepEqual(receipt.required, ["installation", "delivery"]);
  assert.equal(receipt.additionalProperties, false);
});

test("the link contracts scope personal actions to the caller and expose only link metadata", () => {
  const { list, remove, adminList } = platformLinkCapabilities;
  assert.deepEqual([list.id, remove.id, adminList.id], ["identity.platform.link.list", "identity.platform.link.remove", "identity.platform.link.admin.list"]);
  assert.deepEqual(list.input.properties, {});
  assert.deepEqual(Object.keys(remove.input.properties), ["speaker"]);
  assert.equal(remove.input.additionalProperties, false);
  assert.equal(adminList.administrative, true);
  assert.deepEqual(adminList.output, list.output);
  assert.deepEqual(Object.keys(list.output.items.properties ?? {}), ["organization", "speaker", "account", "linkedAt", "lastUsedAt", "revokedAt"]);
  assert.deepEqual(list.output.items.required, ["organization", "speaker", "account", "linkedAt"]);
  assert.deepEqual(Object.values(platformLinkEvents).map(event => event.type), ["identity.platform.link.created", "identity.platform.link.removed"]);
  for (const event of Object.values(platformLinkEvents)) assert.deepEqual(event.data.required, ["speaker", "account"]);
  assert.ok(chatPlatformEvents.mention.data.properties.account);
});
