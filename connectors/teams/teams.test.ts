import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { appId, bearer, botUserId, mention, now, otherKey, published, signed, testCredentials } from "./fixtures.ts";
import { teamsConnector } from "./index.ts";

const card = (body: string) => JSON.parse(body).attachments[0].content;

chatPlatformContract("Microsoft Teams", () => {
  const signedAt = now - 2 * 3600_000;
  const activity = (change: object) => ({ ...mention, ...change });
  return {
    connector: teamsConnector(botUserId), credentials: testCredentials, now, published: published(),
    mention: signed(mention),
    // The Bot Connector service sends an activity again under its id, with a token of its own.
    retry: signed(mention, now - 1000),
    otherMention: signed(activity({ id: "1800000000456" })),
    ignored: signed(activity({ from: { id: "28:another-bot", name: "Another bot" } })),
    wrongSignature: signed(mention, now, {}, otherKey.privateKey),
    old: { delivery: signed(mention, signedAt), signedAt },
    // The token binds the service address, not the body: an activity that names another one is refused.
    altered: { ...signed(mention), rawBody: JSON.stringify(activity({ serviceUrl: "https://smba.trafficmanager.net/emea/" })) },
    privateRecipient: request => JSON.parse(request.body).members[0].id,
    success: { response: { status: 201, body: JSON.stringify({ id: "1800000000789" }) }, message: "1800000000789" },
    refusal: { status: 403, body: JSON.stringify({ error: { code: "BotNotInConversationRoster", message: "The bot is not part of the conversation roster." } }) },
    renderedLinks: body => card(body).body.slice(1).map((block: { inlines: { text: string; selectAction: { url: string } }[] }) =>
      ({ text: block.inlines[0].text, url: block.inlines[0].selectAction.url })),
    stateText: body => card(body).body[0].inlines[0].text,
    issued: { response: { status: 200, body: JSON.stringify({ token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: bearer }) }, bearer, expiresIn: 3599 },
  };
});

test("Teams states what this connector does, what it keeps and how its bot is named", () => {
  const connector = teamsConnector(botUserId);
  assert.equal(connector.platform, "teams");
  assert.deepEqual(connector.credentials, [{ id: "appId", secret: false }, { id: "appSecret", secret: true }, { id: "tenantId", secret: false }]);
  assert.deepEqual(connector.sendsWith, ["appId", "appSecret", "tenantId"]);
  assert.equal(connector.installationFrom, "appId");
  assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
  assert.equal(connector.bot?.(testCredentials), "28:" + appId);
  assert.deepEqual(connector.identify(), { kind: "unsupported", feature: "identify" });
});
