import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { platformIgnoreReasons } from "@open-workspace/core/chat-platform";
import { appId, botUserId, mention, tenant } from "./fixtures.ts";
import { feishuDeliveryId, feishuInstallation, feishuPrivateRevision, readFeishu } from "./receive.ts";

/** A delivery as these functions are given it: verified, then opened. */
const plain = (value: unknown): PlatformDelivery => ({ headers: {}, rawBody: typeof value === "string" ? value : JSON.stringify(value) });
const withMessage = (message: object, sender: object = {}) => ({ ...mention,
  event: { sender: { ...mention.event.sender, ...sender }, message: { ...mention.event.message, ...message } } });
const speaker = { platform: "feishu", workspace: tenant, user: "ou_test_speaker" };

test("a retained private revision must name its original tenant, human, conversation and message", () => {
  const original = { installation: appId, conversation: "oc_group", message: "om_original", text: "First", sentAt: 100, speaker };
  const sender = { sender_type: "user", id_type: "open_id", id: speaker.user, tenant_key: tenant };
  const row = { message_id: original.message, chat_id: original.conversation, msg_type: "text", update_time: "120", updated: true, deleted: false, sender,
    mentions: [{ key: "@_user_1" }], body: { content: JSON.stringify({ text: "Updated @_user_1" }) } };
  const read = (fields: object) => feishuPrivateRevision({ items: [{ ...row, ...fields }] }, original).change;
  assert.deepEqual(read({}), { installation: appId, conversation: "oc_group", message: "om_original", sentAt: 120, sequence: 120, change: "edit", speaker, text: "Updated @…" });
  for (const wrong of [{ chat_id: "oc_else" }, { message_id: "om_else" }, { sender: { ...sender, tenant_key: "elsewhere" } },
    { sender: { ...sender, id: "ou_else" } }, { sender: { ...sender, sender_type: "app" } }, { update_time: "100" }, { updated: false }, { msg_type: "image" }])
    assert.equal(read(wrong), undefined);
  assert.equal(read({ deleted: true, body: undefined })?.change, "remove");
});

test("the request that checks the address carries no delivery id and no installation", () => {
  const delivery = plain({ challenge: "test-challenge", token: "any", type: "url_verification" });
  assert.deepEqual(readFeishu(delivery), { kind: "challenge", challenge: "test-challenge" });
  assert.equal(feishuDeliveryId(delivery), undefined);
  assert.equal(feishuInstallation(delivery), undefined);
});

test("a connector awaiting the bot's id cannot read a mention", () => {
  assert.deepEqual(readFeishu(plain(mention)), { kind: "ignored", reason: "incomplete" });
});

test("a mention of the bot in a group carries its app, the speaker with their tenant, the time and the message to reply to", () => {
  const event = withMessage({ root_id: "om_root", parent_id: "om_parent", thread_id: "omt_topic" },
    { sender_id: { ...mention.event.sender.sender_id, user_id: "employee-number" }, role: "owner", accountId: "claimed-account" });
  const delivery = plain(event);
  assert.deepEqual(readFeishu(delivery, botUserId), { kind: "mention", mention: {
    installation: appId, speaker, text: "@Workspace hello",
    conversation: "oc_test_chat", thread: "om_test_message", deliveryId: "om_test_message", sentAt: 1800000000123,
  } });
  assert.equal(feishuDeliveryId(delivery), "om_test_message");
  assert.equal(feishuInstallation(delivery), appId);
});

test("the service an installation was made for names the speaker's platform", () => {
  const result = readFeishu(plain(mention), botUserId, "lark");
  assert.equal(result.kind, "mention");
  if (result.kind === "mention") assert.deepEqual(result.mention.speaker, { ...speaker, platform: "lark" });
});

test("a message written to the bot directly is read without a mention", () => {
  const result = readFeishu(plain(withMessage({ chat_type: "p2p", content: JSON.stringify({ text: "hello" }), mentions: undefined })), botUserId);
  assert.deepEqual(result, { kind: "mention", mention: {
    installation: appId, speaker, text: "hello", conversation: "oc_test_chat", thread: "om_test_message", deliveryId: "om_test_message", sentAt: 1800000000123, directMessage: true,
  } });
});

test("one message under two events is one delivery, and another event keeps its own id", () => {
  const again = plain({ ...mention, header: { ...mention.header, event_id: "another-event" } });
  assert.equal(feishuDeliveryId(again), feishuDeliveryId(plain(mention)));
  const other = plain({ ...mention, header: { ...mention.header, event_type: "im.message.message_read_v1" }, event: { reader: {} } });
  assert.equal(feishuDeliveryId(other), "test-event");
  assert.equal(feishuInstallation(other), appId);
  assert.deepEqual(readFeishu(other, botUserId), { kind: "ignored", reason: "not_a_mention" });
});

test("every mention key in the text becomes the name it stands for, the longest key first", () => {
  const mentions = Array.from({ length: 10 }, (_unused, index) => ({ key: `@_user_${index + 1}`, id: { open_id: index === 9 ? botUserId : `ou_${index}` }, name: `N${index + 1}` }));
  const result = readFeishu(plain(withMessage({ content: JSON.stringify({ text: "@_user_10 ask @_user_1" }), mentions })), botUserId);
  assert.equal(result.kind === "mention" && result.mention.text, "@N10 ask @N1");
});

test("a rich text message is read as its lines of text", () => {
  const content = { title: "Report", content: [
    [{ tag: "at", user_id: "@_user_1", user_name: "" }, { tag: "text", text: " read ", style: ["bold"] }, { tag: "a", href: "https://example.test/", text: "this page" }],
    [{ tag: "img", image_key: "img_test" }],
    [{ tag: "code_block", language: "GO", text: "return 0" }, { tag: "hr" }],
  ] };
  const result = readFeishu(plain(withMessage({ message_type: "post", content: JSON.stringify(content) })), botUserId);
  assert.equal(result.kind === "mention" && result.mention.text, "Report\n@Workspace read this page\n\nreturn 0");
});

test("a speaker of another tenant than the one the app runs in is outside the installation", () => {
  assert.deepEqual(readFeishu(plain(withMessage({}, { tenant_key: "other-tenant" })), botUserId), { kind: "ignored", reason: "outside_installation" });
  // The same app delivering for another tenant: the speaker is that tenant's own, and the mention names the tenant as theirs.
  const elsewhere = readFeishu(plain({ ...withMessage({}, { tenant_key: "other-tenant" }), header: { ...mention.header, tenant_key: "other-tenant" } }), botUserId);
  assert.equal(elsewhere.kind === "mention" && elsewhere.mention.installation, appId);
  assert.equal(elsewhere.kind === "mention" && elsewhere.mention.speaker.workspace, "other-tenant");
});

test("bots, other messages and incomplete events are ignored with a reason from the interface's list", () => {
  const cases: [unknown, typeof platformIgnoreReasons[number]][] = [
    [withMessage({}, { sender_type: "bot" }), "from_a_bot"],
    [withMessage({}, { sender_type: "app" }), "from_a_bot"],
    [withMessage({}, { sender_id: { open_id: botUserId } }), "from_a_bot"],
    [withMessage({ mentions: [] }), "not_a_mention"],
    [withMessage({ mentions: undefined }), "not_a_mention"],
    [withMessage({ mentions: [{ key: "@_user_1", id: { open_id: "ou_someone_else" }, name: "Someone" }] }), "not_a_mention"],
    [withMessage({ message_type: "image", content: JSON.stringify({ image_key: "img_test" }) }), "not_a_mention"],
    [{ ...mention, header: { ...mention.header, event_type: "im.chat.member.bot.added_v1" } }, "not_a_mention"],
    [{ uuid: "old-event", token: "any", type: "event_callback", event: { type: "message" } }, "not_a_mention"],
    [{ ...mention, schema: "1.0" }, "not_a_mention"],
    [{ type: "url_verification" }, "incomplete"],
    [{ ...mention, event: undefined }, "incomplete"],
    [{ ...mention, event: { ...mention.event, sender: "ou_test_speaker" } }, "incomplete"],
    [withMessage({}, { sender_type: undefined }), "incomplete"],
    [withMessage({}, { sender_id: {} }), "incomplete"],
    [withMessage({}, { tenant_key: "" }), "incomplete"],
    [{ ...mention, header: { ...mention.header, tenant_key: undefined } }, "incomplete"],
    [{ ...mention, header: { ...mention.header, app_id: "" } }, "incomplete"],
    [withMessage({ chat_type: "topic" }), "incomplete"],
    [withMessage({ mentions: "everyone" }), "incomplete"],
    [withMessage({ mentions: [{ id: { open_id: botUserId } }] }), "incomplete"],
    [withMessage({ content: "not JSON" }), "incomplete"],
    [withMessage({ content: JSON.stringify({ text: 7 }) }), "incomplete"],
    [withMessage({ message_type: "post", content: JSON.stringify({ title: "", content: "text" }) }), "incomplete"],
    [withMessage({ chat_id: "" }), "incomplete"],
    [withMessage({ message_id: undefined }), "incomplete"],
    [withMessage({ create_time: "not-a-time" }), "incomplete"],
    [withMessage({ create_time: 1800000000123 }), "incomplete"],
  ];
  for (const [value, reason] of cases) {
    assert.ok(platformIgnoreReasons.includes(reason));
    assert.deepEqual(readFeishu(plain(value), botUserId), { kind: "ignored", reason }, JSON.stringify(value));
  }
  for (const body of ["{", "null", "[]", '"text"']) {
    assert.deepEqual(readFeishu(plain(body), botUserId), { kind: "ignored", reason: "unreadable" });
    assert.equal(feishuDeliveryId(plain(body)), undefined);
    assert.equal(feishuInstallation(plain(body)), undefined);
  }
  assert.equal(feishuDeliveryId(plain({ ...mention, header: { ...mention.header, event_id: "" }, event: {} })), undefined);
});
