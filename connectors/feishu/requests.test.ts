import assert from "node:assert/strict";
import { test } from "node:test";
import { platformSendFailures, type PlatformRequest } from "@open-workspace/core/chat-platform";
import { shownLabel, tenantToken, testCredentials } from "./fixtures.ts";
import { cardLabel, feishuAuthorized, feishuIdentified, feishuRequests, feishuSent } from "./requests.ts";

const { identify, authorize, answer, state, private: privately } = feishuRequests("feishu");
const target = { conversation: "oc_test_chat", thread: "om_test_message" };
const headers = { "content-type": "application/json; charset=utf-8" };
const literal = "@all <at user_id=\"all\"></at> **bold** [text](https://example.test/) & <i>italic</i>\nsecond line";
const card = (text: string, links: object[] = []) => JSON.stringify({ config: { update_multi: true }, elements: [{ tag: "div", text: { tag: "plain_text", content: text } }, ...links] });
const api = "https://open.feishu.cn/open-apis/im/v1/messages";
function sendable(request: PlatformRequest) {
  if (request.kind !== "request") throw new Error("The connector built no request.");
  return request;
}

test("an answer and a first state reply to the message that asked, as a card whose text is shown as written", () => {
  for (const [content, request] of [
    [card(literal), answer({ ...target, text: literal })],
    [card("Waiting for A & B"), state(target, { state: "queued", text: "Waiting for A & B" })],
  ] as const) {
    assert.deepEqual(request, { kind: "request", method: "POST", url: api + "/om_test_message/reply", authorization: "bearer", headers,
      body: JSON.stringify({ content, msg_type: "interactive" }) });
  }
});

test("without a message to reply to, and in a direct conversation, the card goes to the conversation", () => {
  for (const reply of [{ conversation: "oc_test_chat", text: "Answer" }, { conversation: "oc_test_chat", text: "Answer", directMessage: true }]) {
    assert.deepEqual(answer(reply), { kind: "request", method: "POST", url: api + "?receive_id_type=chat_id", authorization: "bearer", headers,
      body: JSON.stringify({ receive_id: "oc_test_chat", msg_type: "interactive", content: card("Answer") }) });
  }
  assert.equal(answer({ ...target, text: "Answer", directMessage: true }).kind, "request");
});

test("a later state and an edited answer update the earlier card, and the answer to that names the same message", () => {
  for (const [content, request] of [
    [card(literal), answer({ ...target, text: literal }, "om_test_reply")],
    [card("Processing <report>"), state(target, { state: "running", text: "Processing <report>" }, "om_test_reply")],
  ] as const) {
    assert.deepEqual(feishuSent({ status: 200, body: '{"code":0,"data":{},"msg":"ok"}' }, sendable(request)), { message: "om_test_reply" });
    assert.deepEqual(request, { kind: "request", method: "PATCH", url: api + "/om_test_reply", authorization: "bearer", headers, body: JSON.stringify({ content }) });
  }
  const odd = sendable(state(target, { state: "done", text: "Finished" }, "om/odd id?"));
  assert.equal(odd.url, api + "/om%2Fodd%20id%3F");
  assert.deepEqual(feishuSent({ status: 200, body: '{"code":0,"data":{}}' }, odd), { message: "om/odd id?" });
});

test("an answer that names no message is read only with the request of an update", () => {
  const empty = { status: 200, body: '{"code":0,"data":{},"msg":"ok"}' };
  assert.deepEqual(feishuSent(empty), { failed: "unknown" });
  assert.deepEqual(feishuSent(empty, sendable(answer({ ...target, text: "Answer" }))), { failed: "unknown" });
  const elsewhere = { kind: "request", method: "PATCH", url: "https://open.feishu.cn/open-apis/im/v1/chats/oc_test_chat", authorization: "bearer", headers, body: "{}" } as const;
  assert.deepEqual(feishuSent(empty, elsewhere), { failed: "unknown" });
});

test("each link is a rich text element with its address in a field and its label written so that nothing in it is read as Markdown", () => {
  const links = [{ text: "[x](https://evil.example) <at id=all></at> *b* _i_ ~s~ `c` &#42;\nnext", url: "https://workspace.example.test/d/1?a=1&b=2" },
    { text: "预算 2026", url: "https://workspace.example.test/d/2" }];
  for (const previous of [undefined, "om_test_reply"]) {
    const request = answer({ ...target, text: literal, links }, previous);
    assert.equal(request.kind, "request");
    const { elements } = JSON.parse(JSON.parse(request.body).content);
    assert.deepEqual(elements[0], { tag: "div", text: { tag: "plain_text", content: literal } });
    assert.equal(elements.length, 3);
    for (const [index, link] of links.entries()) {
      const element = elements[index + 1];
      assert.equal(element.tag, "markdown");
      assert.deepEqual(element.href, { urlVal: { url: link.url } });
      assert.match(element.content, /^\[[\p{L}\p{N} &#;]*\]\(\$urlVal\)$/u);
      assert.equal(shownLabel(element.content), link.text.replace("\n", " "));
    }
  }
  assert.equal(cardLabel("a*b"), "a&#42;b");
  assert.equal(cardLabel("<[_]>~&"), "&#60;&#91;&#95;&#93;&#62;&#126;&#38;");
});

test("files and addresses that are not HTTPS produce only an unsupported result", () => {
  assert.deepEqual(answer({ ...target, text: "Answer", files: ["file_test"] }), { kind: "unsupported", feature: "files" });
  for (const url of ["http://workspace.example.test/", "javascript:alert(1)", "/relative", ""]) {
    assert.deepEqual(answer({ ...target, text: "Answer", links: [{ text: "Label", url }] }), { kind: "unsupported", feature: "links" });
  }
});

test("a private reply is the bot's own message to the speaker, on the speaker's service", () => {
  const speaker = { platform: "feishu", workspace: "test-tenant", user: "ou_test_speaker" };
  const agent = { name: "Clover", image: "https://workspace.example.test/rocket.png" };
  const marked = JSON.parse(sendable(privately({ ...target, personalAgent: agent }, speaker, "Done")).body);
  assert.equal(marked.receive_id, speaker.user);
  assert.deepEqual(JSON.parse(marked.content).header.title, { tag: "plain_text", content: agent.name });
  assert.deepEqual(privately(target, speaker, literal), { kind: "request", method: "POST", url: api + "?receive_id_type=open_id", authorization: "bearer", headers,
    body: JSON.stringify({ receive_id: "ou_test_speaker", msg_type: "interactive", content: card(literal) }) });
  for (const other of [{ ...speaker, platform: "lark" }, { ...speaker, platform: "slack" }, { ...speaker, user: " " }]) {
    assert.deepEqual(privately(target, other, literal), { kind: "unsupported", feature: "privateReplies" });
  }
  const lark = feishuRequests("lark").private(target, { ...speaker, platform: "lark" }, "Hello");
  assert.equal(lark.kind === "request" && lark.url, "https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=open_id");
});

test("the bot is identified by its open id, with the bearer and no body", () => {
  assert.deepEqual(identify(), { kind: "request", method: "GET", url: "https://open.feishu.cn/open-apis/bot/v3/info", authorization: "bearer", headers: {}, body: "" });
  assert.deepEqual(feishuIdentified({ status: 200, body: '{"code":0,"msg":"ok","bot":{"activate_status":2,"open_id":"ou_bot"}}' }), { botUserId: "ou_bot" });
  for (const body of ['{"code":0,"msg":"ok"}', '{"code":0,"bot":{"open_id":""}}', '{"code":0,"bot":"ou_bot"}', "not JSON"]) {
    assert.deepEqual(feishuIdentified({ status: 200, body }), { failed: "unknown" });
  }
  assert.deepEqual(feishuIdentified({ status: 400, body: '{"code":99991663,"msg":"private upstream words"}' }), { failed: "unknown" });
  assert.deepEqual(feishuIdentified({ status: 400, body: '{"code":99991662,"msg":"app not in use"}' }), { failed: "revoked" });
});

test("the app's id and secret are exchanged for a bearer in a request that presents none", () => {
  assert.deepEqual(authorize(testCredentials), { method: "POST", url: "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", headers,
    body: JSON.stringify({ app_id: "cli_test_app", app_secret: "test-app-secret" }) });
  const lark = feishuRequests("lark").authorize({ appId: "cli_x", appSecret: "a secret" });
  assert.ok(!("failed" in lark));
  assert.equal(lark.url, "https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal");
  assert.deepEqual(JSON.parse(lark.body), { app_id: "cli_x", app_secret: "a secret" });
  // Until both are entered there is nothing to exchange. The keys a delivery is checked with are not sent.
  for (const other of [{}, { appId: "cli_test_app" }, { appSecret: "test-app-secret" }, { appId: "", appSecret: "test-app-secret" }, { verificationToken: "t", encryptKey: "k" }] as Record<string, string>[]) {
    assert.deepEqual(authorize(other), { failed: "unknown" });
  }
  assert.ok(!JSON.stringify(authorize(testCredentials)).includes(testCredentials.encryptKey));
  assert.deepEqual(feishuAuthorized({ status: 200, body: JSON.stringify({ code: 0, msg: "ok", tenant_access_token: tenantToken, expire: 7200 }) }), { bearer: tenantToken, expiresIn: 7200 });
  for (const body of ['{"code":0,"expire":7200}', `{"code":0,"tenant_access_token":"${tenantToken}"}`, `{"code":0,"tenant_access_token":"${tenantToken}","expire":0}`,
    `{"code":0,"tenant_access_token":"${tenantToken}","expire":"7200"}`, "{}"]) {
    assert.deepEqual(feishuAuthorized({ status: 200, body }), { failed: "unknown" });
  }
  for (const code of [10014, 10015, 20002, 99991543, 99991662]) {
    assert.deepEqual(feishuAuthorized({ status: 200, body: JSON.stringify({ code, msg: "private upstream words" }) }), { failed: "revoked" });
  }
  assert.deepEqual(feishuAuthorized({ status: 400, body: '{"code":10003,"msg":"invalid param"}' }), { failed: "unknown" });
});

test("Feishu's refusals become the interface's reasons, and its words stay behind", () => {
  assert.deepEqual(feishuSent({ status: 429, body: '{"code":99991400,"msg":"request trigger frequency limit"}' }), { failed: "rate_limited" });
  assert.deepEqual(feishuSent({ status: 429, body: "" }), { failed: "rate_limited" });
  for (const [failed, codes] of [
    ["rate_limited", [99991400, 230020, 1000004, 1000005]],
    ["not_in_conversation", [230002, 232009]],
    ["revoked", [99991662, 99991673]],
    // A bearer that ran out is not a credential that stopped working, and a wrong app secret is never told by a send.
    ["unknown", [99991663, 99991665, 99991661, 10015, 230001, 230011, 230013, 230031, 230099, 1]],
  ] as const) {
    for (const code of codes) for (const status of [200, 400]) {
      const result = feishuSent({ status, body: JSON.stringify({ code, msg: "private upstream words", error: { log_id: "private" } }) });
      assert.deepEqual(result, { failed });
      assert.ok(platformSendFailures.includes(result.failed));
    }
  }
  for (const body of ["null", "not JSON", "{}", "[]", '{"code":"0","data":{"message_id":"om_x"}}', '{"code":0}', '{"code":0,"data":{"message_id":""}}',
    '{"code":"__proto__"}', '{"code":0,"data":{"message_id":7}}']) {
    assert.deepEqual(feishuSent({ status: 200, body }), { failed: "unknown" });
  }
  assert.deepEqual(feishuSent({ status: 500, body: '{"code":0,"data":{"message_id":"om_x"}}' }), { failed: "unknown" });
  assert.deepEqual(feishuSent({ status: 200, body: '{"code":0,"data":{"message_id":"om_x"}}' }), { message: "om_x" });
});
