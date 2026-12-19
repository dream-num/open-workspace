import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { botUserId, mention, now, signed, testCredentials } from "./fixtures.ts";
import { slackConnector } from "./index.ts";

chatPlatformContract("Slack", () => {
  const body = JSON.stringify(mention);
  const delivery = signed(body);
  const signedAt = now - 301_000;
  return {
    connector: slackConnector(botUserId), credentials: testCredentials, now, mention: delivery, directConversation: "D01",
    retry: { ...delivery, headers: { ...delivery.headers, "X-Slack-Retry-Num": "1", "X-Slack-Retry-Reason": "http_timeout" } },
    otherMention: signed(JSON.stringify({ ...mention, event_id: "other-delivery" })),
    ignored: signed(JSON.stringify({ ...mention, event: { ...mention.event, user: botUserId } })),
    wrongSignature: signed(body, undefined, "test-other-secret"), old: { delivery: signed(body, String(signedAt / 1000)), signedAt },
    identity: { response: { status: 200, body: JSON.stringify({ ok: true, user_id: botUserId, bot_id: "test-bot-id" }) }, botUserId },
    privateRecipient: request => JSON.parse(request.body).user,
    success: { response: { status: 200, body: '{"ok":true,"channel":"test-channel","ts":"1800000001.000001"}' }, message: "1800000001.000001" },
    refusal: { status: 200, body: '{"ok":false,"error":"not_in_channel"}' },
    renderedLinks: body => JSON.parse(body).blocks[0].elements[0].elements
      .filter((element: { type: string }) => element.type === "link").map(({ text, url }: { text: string; url: string }) => ({ text, url })),
    stateText: body => JSON.parse(body).blocks[0].elements[0].elements[0].text,
  };
});

test("Slack advertises the operations built for this step", () => {
  const connector = slackConnector(botUserId);
  assert.equal(connector.platform, "slack");
  assert.deepEqual(connector.credentials, [{ id: "signingSecret", secret: true }, { id: "botToken", secret: true }]);
  assert.deepEqual(connector.sendsWith, ["botToken"]);
  assert.equal(connector.installationFrom, undefined);
  assert.deepEqual(connector.origins, ["https://slack.com"]);
  assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
});
