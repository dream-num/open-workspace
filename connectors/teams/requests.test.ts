import assert from "node:assert/strict";
import { test } from "node:test";
import { appId, appSecret, bearer, botUserId, channelConversation, serviceUrl, speaker, tenantId, testCredentials } from "./fixtures.ts";
import { teamsConversation } from "./conversation.ts";
import { teamsConnector } from "./index.ts";

const connector = teamsConnector(botUserId);
const conversation = teamsConversation(serviceUrl, channelConversation);
const activities = "https://smba.trafficmanager.net/amer/v3/conversations/19%3Atest-channel%40thread.tacv2%3Bmessageid%3D1800000000100/activities";
const sent = (request: ReturnType<typeof connector.answer>) => {
  assert.equal(request.kind, "request");
  return request.kind === "request" ? { method: request.method, url: request.url, body: JSON.parse(request.body) } : undefined!;
};
const runs = (body: { attachments: { content: { body: { inlines: object[] }[] } }[] }) => body.attachments[0].content.body.map(block => block.inlines[0]);

test("an answer replies to the message that asked, at the conversation's own service address, as a card read as plain text", () => {
  const request = sent(connector.answer({ conversation, thread: "1800000000123", text: "**Not bold** <at>x</at>", links: [{ text: "Plan\nnext", url: "https://workspace.example.test/d/plan" }] }));
  assert.deepEqual([request.method, request.url], ["POST", activities + "/1800000000123"]);
  assert.equal(request.body.type, "message");
  assert.equal(request.body.replyToId, "1800000000123");
  assert.equal(request.body.text, undefined);
  assert.equal(request.body.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  assert.equal(request.body.attachments[0].content.version, "1.5");
  assert.deepEqual(runs(request.body), [{ type: "TextRun", text: "**Not bold** <at>x</at>" },
    { type: "TextRun", text: "Plan next", selectAction: { type: "Action.OpenUrl", url: "https://workspace.example.test/d/plan" } }]);
});

test("a state without a thread starts the conversation's next message, and a later one updates it in place", () => {
  const first = sent(connector.state({ conversation }, { state: "queued", text: "Queued" }));
  assert.deepEqual([first.method, first.url], ["POST", activities]);
  const update = sent(connector.state({ conversation, thread: "1800000000123" }, { state: "running", text: "Working" }, "1800000000789"));
  assert.deepEqual([update.method, update.url], ["PUT", activities + "/1800000000789"]);
  assert.deepEqual(runs(update.body), [{ type: "TextRun", text: "Working" }]);
  // A conversation that is not on Microsoft's addresses is never sent to.
  assert.deepEqual(connector.state({ conversation: "https://attacker.example.test/v3/conversations/x" }, { state: "queued", text: "Queued" }), { kind: "unsupported", feature: "states" });
  assert.deepEqual(connector.answer({ conversation: "https://attacker.example.test/v3/conversations/x", thread: "1", text: "x" }), { kind: "unsupported", feature: "threads" });
});

test("a private reply opens the speaker's personal chat with the bot by their Entra object id, then sends the message to it", () => {
  const agent = { name: "Clover", image: "https://workspace.example.test/rocket.png" };
  const marked = connector.private({ conversation, personalAgent: agent }, { platform: "teams", workspace: tenantId, user: speaker }, "Done");
  assert.ok(marked.kind === "request" && marked.pending);
  const blocks = JSON.parse(marked.pending).activity.attachments[0].content.body;
  assert.deepEqual(blocks[0], { type: "Image", url: agent.image, altText: agent.name, size: "Small" });
  assert.equal(blocks[1].inlines[0].text, agent.name);
  const first = connector.private({ conversation }, { platform: "teams", workspace: tenantId, user: speaker }, "Link your account");
  assert.ok(first.kind === "request");
  assert.deepEqual([first.method, first.url], ["POST", "https://smba.trafficmanager.net/amer/v3/conversations"]);
  assert.deepEqual(JSON.parse(first.body), { bot: { id: botUserId }, members: [{ id: speaker }], channelData: { tenant: { id: tenantId } }, tenantId, isGroup: false });
  const second = connector.next!({ status: 201, body: JSON.stringify({ id: "a:personal chat" }) }, first);
  assert.ok("kind" in second && second.kind === "request");
  assert.deepEqual([second.method, second.url], ["POST", "https://smba.trafficmanager.net/amer/v3/conversations/a%3Apersonal%20chat/activities"]);
  assert.deepEqual(runs(JSON.parse(second.body)), [{ type: "TextRun", text: "Link your account" }]);
  assert.deepEqual(connector.sent({ status: 201, body: JSON.stringify({ id: "3" }) }), { message: "3" });
  // Where the app is not installed for the person Teams refuses the first step, and nothing follows.
  assert.deepEqual(connector.next!({ status: 403, body: JSON.stringify({ error: { code: "ForbiddenOperationException" } }) }, first), { failed: "not_in_conversation" });
  assert.deepEqual(connector.next!({ status: 201, body: "{}" }, first), { failed: "unknown" });
  // The kept service address is checked again.
  assert.deepEqual(connector.next!({ status: 201, body: JSON.stringify({ id: "a:x" }) }, { ...first, pending: JSON.stringify({ service: "https://attacker.example.test/", activity: {} }) }), { failed: "unknown" });
  assert.deepEqual(connector.private({ conversation }, { platform: "slack", workspace: tenantId, user: speaker }, "x"), { kind: "unsupported", feature: "privateReplies" });
  assert.deepEqual(teamsConnector().private({ conversation }, { platform: "teams", workspace: tenantId, user: speaker }, "x"), { kind: "unsupported", feature: "privateReplies" });
});

test("the bearer comes from the app's own tenant for the Bot Framework's scope", () => {
  const exchange = connector.authorize!(testCredentials);
  assert.ok(!("failed" in exchange));
  assert.equal(exchange.url, `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
  assert.equal(exchange.headers["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(exchange.body)), { grant_type: "client_credentials", client_id: appId, client_secret: appSecret, scope: "https://api.botframework.com/.default" });
  // A tenant id that is not a GUID is never put into the address.
  assert.deepEqual(connector.authorize!({ ...testCredentials, tenantId: "../common" }), { failed: "unknown" });
  const answer = (status: number, body: object) => connector.authorized!({ status, body: JSON.stringify(body) });
  assert.deepEqual(answer(200, { token_type: "Bearer", expires_in: 3599, access_token: bearer }), { bearer, expiresIn: 3599 });
  assert.deepEqual(answer(400, { error: "invalid_client", error_codes: [7000215] }), { failed: "revoked" });
  assert.deepEqual(answer(400, { error: "unauthorized_client", error_codes: [700016] }), { failed: "revoked" });
  assert.deepEqual(answer(400, { error: "invalid_scope" }), { failed: "unknown" });
  assert.deepEqual(answer(429, {}), { failed: "rate_limited" });
  assert.deepEqual(answer(503, {}), { failed: "unavailable" });
});

test("whether the speaker is a member of the conversation is asked with the bot's bearer", () => {
  const mention = { installation: appId, speaker: { platform: "teams", workspace: tenantId, user: speaker }, text: "x", conversation, thread: "1", deliveryId: "d", sentAt: 1 };
  const request = connector.membership!(mention);
  assert.ok(request.kind === "request");
  assert.deepEqual([request.method, request.url, request.authorization, request.body],
    ["GET", `https://smba.trafficmanager.net/amer/v3/conversations/19%3Atest-channel%40thread.tacv2%3Bmessageid%3D1800000000100/members/${speaker}`, "bearer", ""]);
  assert.equal(connector.member!({ status: 200, body: JSON.stringify({ id: "29:x", aadObjectId: speaker.toUpperCase() }) }, mention), true);
  // The answer must be about the speaker: another member, or a member without an Entra object id, proves nothing.
  assert.equal(connector.member!({ status: 200, body: JSON.stringify({ id: "29:y", aadObjectId: "00000000-0000-4000-8000-0000000000ff" }) }, mention), false);
  assert.equal(connector.member!({ status: 200, body: JSON.stringify({ id: "29:y" }) }, mention), false);
  assert.equal(connector.member!({ status: 404, body: JSON.stringify({ error: { code: "MemberNotFoundInConversation" } }) }, mention), false);
  // The bot is not in the conversation's roster: nobody can be shown to be a member of it.
  assert.equal(connector.member!({ status: 403, body: JSON.stringify({ error: { code: "BotNotInConversationRoster" } }) }, mention), false);
  assert.deepEqual(connector.member!({ status: 403, body: "{}" }, mention), { failed: "unknown" });
  assert.deepEqual(connector.member!({ status: 502, body: "" }, mention), { failed: "unavailable" });
});

test("Teams' answers and refusals are read by their codes", () => {
  const read = (status: number, body: unknown) => connector.sent({ status, body: JSON.stringify(body) });
  assert.deepEqual(read(200, { id: "1" }), { message: "1" });
  for (const code of ["BotNotInConversationRoster", "BotDisabledByAdmin", "ConversationBlockedByUser", "ForbiddenOperationException"]) {
    assert.deepEqual(read(403, { error: { code, message: "x" } }), { failed: "not_in_conversation" });
  }
  assert.deepEqual(read(404, { error: { code: "ConversationNotFound" } }), { failed: "not_in_conversation" });
  assert.deepEqual(read(403, { errorCode: 209, message: JSON.stringify({ subCode: "MessageWritesBlocked", details: "Thread is blocked from message writes." }) }), { failed: "not_in_conversation" });
  assert.deepEqual(read(429, { error: { code: "Throttled" } }), { failed: "rate_limited" });
  for (const [status, body] of [[401, { error: { code: "BotNotRegistered" } }], [413, { error: { code: "MessageSizeTooBig" } }], [500, {}], [200, {}]] as const) {
    assert.deepEqual(read(status, body), { failed: "unknown" });
  }
  // What Teams asks to be tried again with backoff is tried again.
  for (const status of [412, 502, 503, 504]) assert.deepEqual(read(status, { error: { code: "ServiceError" } }), { failed: "unavailable" });
});
