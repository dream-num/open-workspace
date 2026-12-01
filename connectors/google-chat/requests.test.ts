import assert from "node:assert/strict";
import { createVerify } from "node:crypto";
import { test } from "node:test";
import { accountKey, bearer, mention, now, privateKey, serviceAccountEmail, space, speaker, testCredentials, thread } from "./fixtures.ts";
import { googleChatConnector } from "./index.ts";

const connector = googleChatConnector("users/app", () => now);
const target = { conversation: space, thread };
const sendable = (request: ReturnType<typeof connector.answer>) => {
  assert.equal(request.kind, "request");
  return request as Extract<typeof request, { kind: "request" }>;
};

test("the service account's assertion is signed with its key and sent to Google's token endpoint, never the key", () => {
  const exchange = connector.authorize!(testCredentials);
  assert.ok(!("failed" in exchange));
  assert.equal(exchange.url, "https://oauth2.googleapis.com/token");
  assert.deepEqual(exchange.headers, { "content-type": "application/x-www-form-urlencoded" });
  const form = new URLSearchParams(exchange.body);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [head, claims, signature] = form.get("assertion")!.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(head, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const read = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.deepEqual({ ...read, iat: undefined, exp: undefined }, { iss: serviceAccountEmail, scope: "https://www.googleapis.com/auth/chat.bot",
    aud: "https://oauth2.googleapis.com/token", iat: undefined, exp: undefined });
  // Issued by the connector's clock, an hour long.
  assert.equal(read.iat, now / 1000);
  assert.equal(read.exp - read.iat, 3600);
  assert.ok(createVerify("RSA-SHA256").update(head + "." + claims).verify(accountKey.publicKey, Buffer.from(signature, "base64url")));
  assert.ok(!exchange.body.includes("PRIVATE KEY"));
});

test("the key is taken from Google's JSON key file too, only for the address entered, and nothing else signs", () => {
  const file = JSON.stringify({ type: "service_account", project_id: "example-project", private_key_id: "k", private_key: privateKey, client_email: serviceAccountEmail });
  assert.ok(!("failed" in connector.authorize!({ ...testCredentials, privateKey: file })));
  // A one-line field drops the key's line breaks, and a key copied out of the file keeps them escaped: both are read.
  assert.ok(!("failed" in connector.authorize!({ ...testCredentials, privateKey: privateKey.replace(/\n/g, "") })));
  assert.ok(!("failed" in connector.authorize!({ ...testCredentials, privateKey: privateKey.replace(/\n/g, "\\n") })));
  assert.ok(!("failed" in connector.authorize!({ ...testCredentials, privateKey: file.replace(/,/g, ",\n") })));
  for (const credentials of [{ ...testCredentials, privateKey: JSON.stringify({ ...JSON.parse(file), client_email: "other@example-project.iam.gserviceaccount.com" }) },
    { ...testCredentials, privateKey: JSON.stringify({ ...JSON.parse(file), type: "authorized_user" }) },
    { ...testCredentials, privateKey: "not a key" }, { ...testCredentials, serviceAccountEmail: "someone@example.test" }, { projectNumber: testCredentials.projectNumber }]) {
    assert.deepEqual(connector.authorize!(credentials), { failed: "unknown" });
  }
});

test("Google's OAuth answers: a bearer, a refused account, a limit and an outage", () => {
  const answer = (status: number, body: object) => connector.authorized!({ status, body: JSON.stringify(body) });
  assert.deepEqual(answer(200, { access_token: bearer, expires_in: 3599, token_type: "Bearer" }), { bearer, expiresIn: 3599 });
  for (const error of ["invalid_grant", "invalid_client", "unauthorized_client", "disabled_client", "deleted_client"]) {
    assert.deepEqual(answer(400, { error, error_description: "Invalid JWT Signature." }), { failed: "revoked" }, error);
  }
  assert.deepEqual(answer(400, { error: "invalid_scope" }), { failed: "unknown" });
  // A refusal of the assertion's times is the workspace's clock, not a revoked key.
  assert.deepEqual(answer(400, { error: "invalid_grant", error_description: "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim." }), { failed: "unknown" });
  assert.deepEqual(answer(429, {}), { failed: "rate_limited" });
  assert.deepEqual(answer(503, {}), { failed: "unavailable" });
});

test("an answer and a state reply in the thread, as the app, with links as buttons and no markup of Google Chat's", () => {
  const request = sendable(connector.answer({ ...target, text: "Hi <users/all> and <https://evil.example|here>", links: [{ text: "Plan\nnow", url: "https://workspace.example.test/d/plan" }] }));
  assert.deepEqual([request.method, request.url], ["POST", `https://chat.googleapis.com/v1/${space}/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`]);
  const body = JSON.parse(request.body);
  assert.equal(body.text, "Hi <\u200busers/all> and <\u200bhttps://evil.example|here>");
  // Chat's own syntax, whatever the app's setting: Markdown would make [label](address) a disguised link.
  assert.equal(body.markupSyntax, "MARKUP_SYNTAX_CHAT");
  assert.deepEqual(body.thread, { name: thread });
  assert.deepEqual(body.cardsV2[0].card.sections[0].widgets[0].buttonList.buttons, [{ text: "Plan now", onClick: { openLink: { url: "https://workspace.example.test/d/plan" } } }]);
  // Without a thread, a message of its own in the space.
  const alone = sendable(connector.state({ conversation: space }, { state: "queued", text: "Queued" }));
  assert.equal(alone.url, `https://chat.googleapis.com/v1/${space}/messages`);
  assert.deepEqual(JSON.parse(alone.body), { text: "Queued", markupSyntax: "MARKUP_SYNTAX_CHAT" });
});

test("a later state or the answer updates the app's message in place, its buttons with it", () => {
  const message = space + "/messages/reply.reply";
  const update = sendable(connector.answer({ ...target, text: "Done", links: [{ text: "Plan", url: "https://workspace.example.test/d/plan" }] }, message));
  assert.deepEqual([update.method, update.url], ["PATCH", `https://chat.googleapis.com/v1/${message}?updateMask=text,cardsV2`]);
  assert.equal(JSON.parse(update.body).cardsV2.length, 1);
  // The syntax goes with the text, never into the mask.
  assert.deepEqual(JSON.parse(sendable(connector.state(target, { state: "running", text: "Working" }, message)).body), { text: "Working", markupSyntax: "MARKUP_SYNTAX_CHAT", cardsV2: [] });
  // A message of another space, or no message's name, is not sent anywhere.
  assert.deepEqual(connector.answer({ ...target, text: "x" }, "spaces/OTHER/messages/x"), { kind: "unsupported", feature: "editAnswer" });
  assert.deepEqual(connector.answer({ ...target, text: "x" }, "../../v1/other"), { kind: "unsupported", feature: "editAnswer" });
});

test("a private message names the speaker as its only viewer, in the space and thread where they asked", () => {
  const agent = { name: "Clover", image: "https://workspace.example.test/rocket.png" };
  const marked = sendable(connector.private({ ...target, personalAgent: agent }, { platform: "googlechat", workspace: "test-domain", user: speaker }, "Done"));
  assert.deepEqual(JSON.parse(marked.body).cardsV2[0].card.header, { title: agent.name, imageUrl: agent.image, imageAltText: agent.name });
  assert.deepEqual(JSON.parse(marked.body).privateMessageViewer, { name: speaker });
  const request = sendable(connector.private(target, { platform: "googlechat", workspace: "test-domain", user: speaker }, "Link your account"));
  const body = JSON.parse(request.body);
  assert.deepEqual(body.privateMessageViewer, { name: speaker });
  assert.equal(body.markupSyntax, "MARKUP_SYNTAX_CHAT");
  assert.deepEqual(body.thread, { name: thread });
  assert.deepEqual(connector.private(target, { platform: "slack", workspace: "T1", user: "U1" }, "x"), { kind: "unsupported", feature: "privateReplies" });
  assert.deepEqual(connector.private(target, { platform: "googlechat", workspace: "d", user: "someone@example.test" }, "x"), { kind: "unsupported", feature: "privateReplies" });
});

test("only a space's and a thread's names are addresses; files are not sent", () => {
  for (const conversation of ["https://attacker.example.test/v1/spaces/x", "spaces/x/../../y", "spaces/"]) {
    assert.equal(connector.answer({ conversation, text: "x" }).kind, "unsupported", conversation);
  }
  assert.equal(connector.answer({ conversation: space, thread: "spaces/OTHER/threads/x", text: "x" }).kind, "unsupported");
  assert.deepEqual(connector.answer({ ...target, text: "x", files: ["f"] }), { kind: "unsupported", feature: "files" });
});

test("membership is asked of the space as the app, and read from Google's answer", () => {
  const mentioned = { installation: "1", speaker: { platform: "googlechat", workspace: "d", user: speaker }, text: "", conversation: space, deliveryId: mention.message.name, sentAt: 0 };
  const request = sendable(connector.membership!(mentioned));
  assert.deepEqual([request.method, request.url], ["GET", `https://chat.googleapis.com/v1/${space}/members/112233445566778899000`]);
  const member = (status: number, body: object) => connector.member!({ status, body: JSON.stringify(body) }, mentioned);
  const own = { name: space + "/members/1", member: { name: speaker, type: "HUMAN" } };
  assert.equal(member(200, { ...own, state: "JOINED" }), true);
  assert.equal(member(200, { ...own, state: "INVITED" }), false);
  // Only the speaker's own membership proves anything: another member's, or one naming nobody, does not.
  assert.equal(member(200, { ...own, state: "JOINED", member: { name: "users/999", type: "HUMAN" } }), false);
  assert.equal(member(200, { name: space + "/members/1", state: "JOINED" }), false);
  assert.equal(member(404, { error: { code: 404, status: "NOT_FOUND" } }), false);
  assert.deepEqual(member(403, { error: { code: 403, status: "PERMISSION_DENIED" } }), { failed: "not_in_conversation" });
  assert.deepEqual(member(429, {}), { failed: "rate_limited" });
});

test("Chat API answers: a message's name, the app gone from the space, limits and outages", () => {
  const sent = (status: number, body: object) => connector.sent({ status, body: JSON.stringify(body) });
  assert.deepEqual(sent(200, { name: space + "/messages/a.b" }), { message: space + "/messages/a.b" });
  assert.deepEqual(sent(200, { name: "elsewhere" }), { failed: "unknown" });
  assert.deepEqual(sent(403, { error: { code: 403, status: "PERMISSION_DENIED" } }), { failed: "not_in_conversation" });
  assert.deepEqual(sent(404, { error: { code: 404, status: "NOT_FOUND" } }), { failed: "not_in_conversation" });
  assert.deepEqual(sent(400, { error: { code: 400, status: "INVALID_ARGUMENT" } }), { failed: "unknown" });
  assert.deepEqual(sent(429, {}), { failed: "rate_limited" });
  assert.deepEqual(sent(503, {}), { failed: "unavailable" });
});
