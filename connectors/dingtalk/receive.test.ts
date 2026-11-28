import assert from "node:assert/strict";
import { test } from "node:test";
import { chatbotUserId, conversationId, corp, message, mention, robotCode, staffId } from "./fixtures.ts";
import { dingtalkDeliveryId, dingtalkInstallation, dingtalkTenant, directConversation, readDingtalk } from "./receive.ts";

const delivery = (rawBody: string) => ({ headers: {}, rawBody });
const read = (changes: object = {}) => readDingtalk(delivery(message(changes)));

test("a mention in a group names the robot, the speaker's organization and userId, the group and the message", () => {
  assert.deepEqual(read(), { kind: "mention", mention: {
    installation: robotCode, speaker: { platform: "dingtalk", workspace: corp, user: staffId }, text: "hello",
    conversation: conversationId, deliveryId: mention.msgId, sentAt: mention.createAt,
  } });
  assert.equal(dingtalkInstallation(delivery(message())), robotCode);
  assert.equal(dingtalkDeliveryId(delivery(message())), mention.msgId);
});

test("a message written to the robot needs no mention and is answered to the person", () => {
  const direct = read({ conversationType: "1", isInAtList: undefined, conversationTitle: undefined });
  assert.equal(direct.kind, "mention");
  assert.equal(direct.mention.conversation, directConversation + staffId);
});

test("what is not a mention for this robot is ignored with its reason", () => {
  assert.deepEqual(readDingtalk(delivery("not json")), { kind: "ignored", reason: "unreadable" });
  assert.deepEqual(read({ isInAtList: false }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ msgtype: "picture", text: undefined }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ senderId: chatbotUserId }), { kind: "ignored", reason: "from_a_bot" });
  // A member of another organization in a group shared between organizations.
  assert.deepEqual(read({ senderCorpId: "another-corp" }), { kind: "ignored", reason: "outside_installation" });
  assert.deepEqual(read({ senderCorpId: undefined }), { kind: "ignored", reason: "outside_installation" });
  for (const changes of [{ robotCode: undefined }, { msgId: "" }, { conversationType: "3" }, { chatbotCorpId: undefined }, { senderStaffId: undefined },
    { conversationId: undefined }, { createAt: "1800000000000" }, { text: { content: 1 } }]) {
    assert.deepEqual(read(changes), { kind: "ignored", reason: "incomplete" }, JSON.stringify(changes));
  }
});

test("nothing DingTalk says beyond the speaker's ids is read, and the reply address it offers is not kept", () => {
  const event = read({ senderNick: "Someone Else", isAdmin: true, senderUnionId: "test-union" });
  assert.ok(event.kind === "mention");
  assert.ok(!JSON.stringify(event).includes("sendBySession"));
  assert.ok(!JSON.stringify(event).includes("Someone Else"));
});

test("the robot's organization is what identity pins the installation to", () => {
  assert.equal(dingtalkTenant(delivery(message())), corp);
  // Ignored messages name it too, so that the first verified post of any kind pins it.
  assert.equal(dingtalkTenant(delivery(message({ msgtype: "picture", text: undefined }))), corp);
  for (const chatbotCorpId of [undefined, "", 7]) assert.equal(dingtalkTenant(delivery(message({ chatbotCorpId }))), undefined);
  assert.equal(dingtalkTenant(delivery("not json")), undefined);
});
