import assert from "node:assert/strict";
import { test } from "node:test";
import { platformInstallationGrantSchema, platformMentionReply } from "./chat-platform-grants.ts";
import { chatPlatformEvents } from "./chat-platform-installations.ts";
import { validAuthorizationDetails } from "./grant.ts";

test("a platform grant requests a reply for its client and a delegated mention names the linked account", () => {
  assert.deepEqual(platformMentionReply("app"), { type: "open_workspace_grant", actions: ["reply"], resource: { kind: "identity.app", id: "app" } });
  assert.ok(validAuthorizationDetails([platformMentionReply("app")]));
  assert.equal(platformInstallationGrantSchema.properties.additionalDetails.minItems, 0);
  const { properties, dependencies } = chatPlatformEvents.mention.data;
  assert.deepEqual(dependencies.delegation, ["account"]);
  assert.deepEqual(properties.delegation.required, ["client", "name", "grant"]);
  assert.equal(properties.delegation.additionalProperties, false);
});
