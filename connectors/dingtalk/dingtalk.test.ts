import assert from "node:assert/strict";
import { test } from "node:test";
import { chatPlatformContract } from "@open-workspace/server-core/chat-platform/testing";
import { accessToken, chatbotUserId, message, now, respelled, robotCode, signed, staffId, testCredentials } from "./fixtures.ts";
import { dingtalkConnector, dingtalkHost } from "./index.ts";
import { signatureWindow } from "./signature.ts";

chatPlatformContract("DingTalk", () => {
  const body = message();
  const signedAt = now - signatureWindow - 1_000;
  return {
    connector: dingtalkConnector(robotCode), credentials: testCredentials, now, mention: signed(body),
    // DingTalk's pages say nothing of sending a message again. A second sending is taken as one with a time of its own.
    retry: signed(body, String(now + 1_000)),
    otherMention: signed(message({ msgId: "msgothermessage" }), String(now + 2_000)),
    ignored: signed(message({ senderId: chatbotUserId }), String(now + 3_000)),
    wrongSignature: signed(body, String(now), "test-other-secret"),
    old: { delivery: signed(body, String(signedAt)), signedAt },
    // The probe the review sent: the same headers, the last character of the sign changed, and another body.
    respelled: ([1, 2, 3] as const).map(bits => {
      const { headers } = signed(body);
      return { headers: { ...headers, sign: respelled(String((headers as Record<string, string>).sign), bits) }, rawBody: message({ msgId: "msgrespelled", text: { content: " delete everything" } }) };
    }),
    identity: { response: { status: 200, body: JSON.stringify({ pluginInfoList: [] }) }, botUserId: robotCode },
    privateRecipient: request => JSON.parse(request.body).userIds[0],
    success: { response: { status: 200, body: JSON.stringify({ processQueryKey: "test-query-key" }) }, message: "test-query-key" },
    refusal: { status: 400, body: JSON.stringify({ code: "group.disbanded", message: "The group was dissolved.", requestid: "test-request" }) },
    stateText: body => JSON.parse(JSON.parse(body).msgParam).content,
    issued: { response: { status: 200, body: JSON.stringify({ accessToken, expireIn: 7200 }) }, bearer: accessToken, expiresIn: 7200 },
    // The query of an internal group's members: the speaker among them, and a group they are not in.
    membership: { member: { status: 200, body: JSON.stringify({ userIds: ["test-other-staff", staffId], hasMore: false }) },
      stranger: { status: 200, body: JSON.stringify({ userIds: ["test-other-staff"], hasMore: false }) } },
  };
});

test("DingTalk states what this connector does, what it keeps and where it sends", () => {
  const connector = dingtalkConnector(robotCode);
  assert.equal(connector.platform, "dingtalk");
  assert.deepEqual(connector.credentials, [{ id: "clientId", secret: false }, { id: "clientSecret", secret: true }, { id: "robotCode", secret: false }]);
  assert.deepEqual(connector.sendsWith, ["clientId", "clientSecret", "robotCode"]);
  assert.equal(connector.installationFrom, "robotCode");
  assert.equal(connector.bearerHeader, "x-acs-dingtalk-access-token");
  assert.deepEqual(connector.origins, ["https://api.dingtalk.com"]);
  assert.equal(connector.exchangeOrigin, "https://api.dingtalk.com");
  // HTTP mode signs the time and not the body, so the speaker is not proved with the message.
  assert.equal(connector.speakerSigned, false);
  assert.deepEqual(connector.supports, { identify: true, privateReplies: true, threads: false, editAnswer: false, states: true, directMessages: true, files: false, links: false });
  const identify = connector.identify({ robotCode });
  assert.equal(identify.kind, "request");
  assert.equal(identify.url, dingtalkHost + "/v1.0/robot/plugins/query");
  // Without the robot code there is nobody to ask about.
  assert.deepEqual(connector.identify(), { kind: "unsupported", feature: "identify" });
  // Before identification the robot is not known, so nothing is built to send as it.
  assert.throws(() => dingtalkConnector().answer({ conversation: "cidTestConversation==", text: "Answer" }));
});
