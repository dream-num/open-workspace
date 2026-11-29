import assert from "node:assert/strict";
import { test } from "node:test";
import { slackConnector } from "./index.ts";

test("the Slack manifest keeps the full supplied URL and requests only the bot scopes for mentions and replies (AGP-091)", () => {
  const requestUrl = "https://example.test/installed/team/events?installation=test";
  const { manifest } = slackConnector();
  assert.deepEqual(manifest({ appName: "Workspace", requestUrl }), {
    display_information: { name: "Workspace" },
    features: { bot_user: { display_name: "Workspace" } },
    oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write", "channels:read", "groups:read", "files:write"] } },
    settings: { event_subscriptions: { request_url: requestUrl, bot_events: ["app_mention"] } },
  });
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment"]) {
    assert.throws(() => manifest({ appName: "Workspace", requestUrl: url }), /Slack events URL/);
  }
  assert.throws(() => manifest({ appName: "Workspace" }), /Slack events URL/);
});
