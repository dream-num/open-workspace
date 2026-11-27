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

test("a private reply opens the speaker's personal chat with the bot, by their Entra object id, with the message in it", () => {
  const request = sent(connector.private({ conversation }, { platform: "teams", workspace: tenantId, user: speaker }, "Link your account"));
  assert.deepEqual([request.method, request.url], ["POST", "https://smba.trafficmanager.net/amer/v3/conversations"]);
  assert.deepEqual({ ...request.body, activity: undefined }, { bot: { id: botUserId }, members: [{ id: speaker }], channelData: { tenant: { id: tenantId } },
    tenantId, isGroup: false, activity: undefined });
  assert.deepEqual(runs(request.body.activity), [{ type: "TextRun", text: "Link your account" }]);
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
});

test("Teams' answers and refusals are read by their codes", () => {
  const read = (status: number, body: unknown, request?: Parameters<typeof connector.sent>[1]) => connector.sent({ status, body: JSON.stringify(body) }, request);
  assert.deepEqual(read(200, { id: "1" }), { message: "1" });
  const create = connector.private({ conversation }, { platform: "teams", workspace: tenantId, user: speaker }, "x");
  assert.ok(create.kind === "request");
  assert.deepEqual(read(201, { id: "a:conversation", activityId: "2" }, create), { message: "2" });
  assert.deepEqual(read(201, { id: "a:conversation" }, create), { failed: "unknown" });
  for (const code of ["BotNotInConversationRoster", "BotDisabledByAdmin", "ConversationBlockedByUser", "ForbiddenOperationException"]) {
    assert.deepEqual(read(403, { error: { code, message: "x" } }), { failed: "not_in_conversation" });
  }
  assert.deepEqual(read(404, { error: { code: "ConversationNotFound" } }), { failed: "not_in_conversation" });
  assert.deepEqual(read(403, { errorCode: 209, message: JSON.stringify({ subCode: "MessageWritesBlocked", details: "Thread is blocked from message writes." }) }), { failed: "not_in_conversation" });
  assert.deepEqual(read(429, { error: { code: "Throttled" } }), { failed: "rate_limited" });
  for (const [status, body] of [[401, { error: { code: "BotNotRegistered" } }], [413, { error: { code: "MessageSizeTooBig" } }], [500, {}], [200, {}]] as const) {
    assert.deepEqual(read(status, body), { failed: "unknown" });
  }
});
