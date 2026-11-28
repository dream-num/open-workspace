import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { botUserId, mention, now, shownLabel, signed, tenantToken, testCredentials } from "./fixtures.ts";
import { feishuConnector, feishuHosts } from "./index.ts";

const card = (body: string) => JSON.parse(JSON.parse(body).content);

for (const platform of ["feishu", "lark"] as const) {
  chatPlatformContract(platform === "feishu" ? "Feishu" : "Lark", () => {
    const body = JSON.stringify(mention);
    const signedAt = now - 301_000;
    const event = (message: object, sender: object = {}) => JSON.stringify({ ...mention,
      event: { sender: { ...mention.event.sender, ...sender }, message: { ...mention.event.message, ...message } } });
    return {
      connector: feishuConnector(botUserId, platform), credentials: testCredentials, now, mention: signed(body),
      // Feishu sends an event again under the same ids. Each sending is encrypted and signed anew.
      retry: signed(body),
      otherMention: signed(event({ message_id: "om_other_message" })),
      ignored: signed(event({}, { sender_type: "bot" })),
      wrongSignature: signed(body, undefined, "test other key"),
      old: { delivery: signed(body, String(signedAt / 1000)), signedAt },
      identity: { response: { status: 200, body: JSON.stringify({ code: 0, msg: "ok", bot: { activate_status: 2, app_name: "Workspace", open_id: botUserId } }) }, botUserId },
      privateRecipient: request => JSON.parse(request.body).receive_id,
      success: { response: { status: 200, body: JSON.stringify({ code: 0, msg: "success", data: { message_id: "om_test_reply", chat_id: "oc_test_chat" } }) }, message: "om_test_reply" },
      refusal: { status: 400, body: JSON.stringify({ code: 230002, msg: "Bot/User can NOT be out of the chat." }) },
      renderedLinks: body => card(body).elements.filter((element: { tag: string }) => element.tag === "markdown")
        .map((element: { content: string; href: { urlVal: { url: string } } }) => ({ text: shownLabel(element.content), url: element.href.urlVal.url })),
      stateText: body => card(body).elements[0].text.content,
      issued: { response: { status: 200, body: JSON.stringify({ code: 0, msg: "ok", tenant_access_token: tenantToken, expire: 7200 }) }, bearer: tenantToken, expiresIn: 7200 },
      edited: { status: 200, body: '{"code":0,"data":{},"msg":"ok"}' },
    };
  });

  test(`${platform} states what this connector does and which service it talks to`, () => {
    const connector = feishuConnector(botUserId, platform);
    assert.equal(connector.platform, platform);
    assert.deepEqual(connector.credentials, [{ id: "appId", secret: false }, { id: "appSecret", secret: true },
      { id: "verificationToken", secret: true }, { id: "encryptKey", secret: true }]);
    assert.deepEqual(connector.sendsWith, ["appId", "appSecret"]);
    assert.equal(connector.installationFrom, "appId");
    assert.deepEqual(connector.origins, [feishuHosts[platform]]);
    assert.equal(connector.exchangeOrigin, feishuHosts[platform]);
    assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
    const identify = connector.identify();
    assert.equal(identify.kind, "request");
    assert.ok(identify.url.startsWith(feishuHosts[platform] + "/open-apis/"));
  });
}

test("the two services have their own addresses", () => {
  assert.deepEqual(feishuHosts, { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" });
});
