import assert from "node:assert/strict";
import { test } from "node:test";
import { slackConnector } from "./index.ts";

test("the Slack manifest keeps the full supplied URL and requests only the bot scopes for mentions and replies (AGP-091)", () => {
  const requestUrl = "https://example.test/installed/team/events?installation=test";
  const { manifest } = slackConnector();
  assert.deepEqual(manifest({ appName: "Workspace", requestUrl }), {
    display_information: { name: "Workspace" },
    features: { bot_user: { display_name: "Workspace" }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write", "channels:read", "groups:read", "files:write", "reactions:read", "im:history"] } },
    settings: { event_subscriptions: { request_url: requestUrl, bot_events: ["app_mention", "reaction_added", "message.im"] } },
  });
  for (const url of ["http://example.test", "https://user@example.test", "https://example.test/events#fragment"]) {
    assert.throws(() => manifest({ appName: "Workspace", requestUrl: url }), /Slack events URL/);
  }
  assert.throws(() => manifest({ appName: "Workspace" }), /Slack events URL/);
});

test("only a separately selected private-channel installation asks for ordinary text and author names (BRG-052)", () => {
  const manifest = slackConnector().manifest({ appName: "Workspace", requestUrl: "https://example.test/events", privateChannelMessages: true });
  assert.deepEqual(manifest.oauth_config, { scopes: { bot: ["app_mentions:read", "chat:write", "channels:read", "groups:read", "files:write", "reactions:read", "im:history", "groups:history", "users:read"] } });
  assert.deepEqual(manifest.settings, { event_subscriptions: { request_url: "https://example.test/events", bot_events: ["app_mention", "reaction_added", "message.im", "message.groups"] } });
});
