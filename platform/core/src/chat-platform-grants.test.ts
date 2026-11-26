import assert from "node:assert/strict";
import { test } from "node:test";
import { platformInstallationGrantSchema, platformMentionReply, type PlatformMentionReplyDetail } from "./chat-platform-grants.ts";
import { chatPlatformEvents } from "./chat-platform-installations.ts";
import { authorizationDetailType, validAuthorizationDetails } from "./grant.ts";

test("a platform grant requests a reply for its client and a delegated mention names the linked account", () => {
  assert.deepEqual(platformMentionReply, { act: "reply", resource: "identity.app" });
  const reply: PlatformMentionReplyDetail = { type: authorizationDetailType, actions: [platformMentionReply.act],
    resource: { kind: platformMentionReply.resource, id: "installation-client" } };
  assert.ok(validAuthorizationDetails([reply]));
  assert.equal(platformInstallationGrantSchema.properties.additionalDetails.minItems, 0);
  const { properties, dependencies } = chatPlatformEvents.mention.data;
  assert.deepEqual(dependencies.delegation, ["account"]);
  assert.deepEqual(properties.delegation.required, ["client", "name", "grant"]);
  assert.equal(properties.delegation.additionalProperties, false);
});
