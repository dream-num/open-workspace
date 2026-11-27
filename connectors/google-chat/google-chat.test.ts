import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { bearer, botUserId, mention, now, otherKey, projectNumber, published, signed, space, testCredentials } from "./fixtures.ts";
import { googleChatConnector } from "./index.ts";

chatPlatformContract("Google Chat", () => {
  const signedAt = now - 2 * 3600_000;
  const event = (change: { message?: object; user?: object; space?: object } & Record<string, unknown>) =>
    ({ ...mention, ...change, message: { ...mention.message, ...change.message }, user: { ...mention.user, ...change.user }, space: { ...mention.space, ...change.space } });
  return {
    connector: googleChatConnector(botUserId), credentials: testCredentials, now, published: published(),
    mention: signed(mention),
    // Should Google Chat send an event again, it names the same message, under a token of its own.
    retry: signed(mention, now - 1000),
    otherMention: signed(event({ message: { name: space + "/messages/other.other" } })),
    ignored: signed(event({ user: { type: "BOT" }, message: { sender: { name: mention.user.name, type: "BOT" } } })),
    wrongSignature: signed(mention, now, {}, otherKey.privateKey),
    old: { delivery: signed(mention, signedAt), signedAt },
    // The token binds no body: an event of another Google Workspace customer under it is refused.
    altered: { ...signed(mention), rawBody: JSON.stringify({ ...JSON.parse(signed(mention).rawBody), space: { ...mention.space, customer: "customers/C0other99" } }) },
    privateRecipient: request => JSON.parse(request.body).privateMessageViewer.name,
    // spaces.members.get: the speaker's membership, and 404 for someone who is not in the space.
    membership: { member: { status: 200, body: JSON.stringify({ name: `${space}/members/112233445566778899000`, state: "JOINED", role: "ROLE_MEMBER",
      member: { name: mention.user.name, type: "HUMAN" } }) },
    stranger: { status: 404, body: JSON.stringify({ error: { code: 404, message: "Membership not found.", status: "NOT_FOUND" } }) } },
    success: { response: { status: 200, body: JSON.stringify({ name: space + "/messages/reply.reply", text: "Answer" }) }, message: space + "/messages/reply.reply" },
    refusal: { status: 403, body: JSON.stringify({ error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }) },
    renderedLinks: body => (JSON.parse(body).cardsV2[0].card.sections[0].widgets[0].buttonList.buttons as { text: string; onClick: { openLink: { url: string } } }[])
      .map(button => ({ text: button.text, url: button.onClick.openLink.url })),
    stateText: body => JSON.parse(body).text,
    issued: { response: { status: 200, body: JSON.stringify({ access_token: bearer, expires_in: 3599, token_type: "Bearer" }) }, bearer, expiresIn: 3599 },
  };
});

test("Google Chat states what this connector does, what it keeps and how its app is named", () => {
  const connector = googleChatConnector(botUserId);
  assert.equal(connector.platform, "googlechat");
  assert.deepEqual(connector.credentials, [{ id: "projectNumber", secret: false }, { id: "serviceAccountEmail", secret: false },
    { id: "privateKey", secret: true }, { id: "customerId", secret: false }, { id: "domainId", secret: false }]);
  assert.deepEqual(connector.sendsWith, ["serviceAccountEmail", "privateKey"]);
  assert.equal(connector.installationFrom, "projectNumber");
  assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
  assert.equal(connector.bot?.(testCredentials), "users/app");
  assert.deepEqual(connector.identify(), { kind: "unsupported", feature: "identify" });
  assert.equal(connector.speakerSigned, false);
  assert.deepEqual(connector.origins, ["https://chat.googleapis.com"]);
  assert.equal(connector.exchangeOrigin, "https://oauth2.googleapis.com");
  assert.equal(projectNumber, testCredentials.projectNumber);
});
