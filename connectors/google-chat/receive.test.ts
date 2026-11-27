import assert from "node:assert/strict";
import { test } from "node:test";
import { domainId, mention, projectNumber, sentAt, signed, space, speaker, thread } from "./fixtures.ts";
import { googleChatDeliveryId, googleChatInstallation, readGoogleChat } from "./receive.ts";

type Change = { message?: Record<string, unknown>; user?: Record<string, unknown>; space?: Record<string, unknown> } & Record<string, unknown>;
const event = (change: Change = {}) => ({ ...mention, ...change, message: { ...mention.message, ...change.message },
  user: { ...mention.user, ...change.user }, space: { ...mention.space, ...change.space } });
const read = (change?: Change) => readGoogleChat(signed(event(change)));

test("a mention in a space is read with the speaker's user id in their domain, the space, the thread and the text without the app", () => {
  assert.deepEqual(readGoogleChat(signed(mention)), { kind: "mention", mention: {
    installation: projectNumber, speaker: { platform: "googlechat", workspace: domainId, user: speaker },
    text: "hello", conversation: space, thread, deliveryId: mention.message.name, sentAt,
  } });
  assert.equal(googleChatInstallation(signed(mention)), projectNumber);
  assert.equal(googleChatDeliveryId(signed(mention)), mention.message.name);
  // Without argumentText the text is read as written.
  const plain = read({ message: { argumentText: undefined, text: "@Workspace what is new" } });
  assert.equal(plain.kind === "mention" && plain.mention.text, "@Workspace what is new");
});

test("in a direct message everything is for the app; in a space only a mention of an app is", () => {
  const direct = read({ space: { spaceType: "DIRECT_MESSAGE", singleUserBotDm: true, customer: undefined }, message: { annotations: [], argumentText: "summarize the plan" } });
  assert.equal(direct.kind, "mention");
  assert.equal(direct.kind === "mention" && direct.mention.text, "summarize the plan");
  // Outside a named space an answer is a message of its own: the Chat API names a thread only in named spaces.
  assert.equal(direct.kind === "mention" && direct.mention.thread, undefined);
  const group = read({ space: { spaceType: "GROUP_CHAT" } });
  assert.equal(group.kind === "mention" && group.mention.thread, undefined);
  const room = read({ space: { spaceType: undefined, type: "ROOM" } });
  assert.equal(room.kind === "mention" && room.mention.thread, thread);
  // The deprecated type of older events says the same.
  assert.equal(read({ space: { spaceType: undefined, type: "DM" }, message: { annotations: [] } }).kind, "mention");
  assert.deepEqual(read({ message: { annotations: [] } }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ message: { annotations: [{ type: "USER_MENTION", userMention: { user: { name: "users/1", type: "HUMAN" } } }] } }), { kind: "ignored", reason: "not_a_mention" });
  // A mention that added the app to the space arrives as ADDED_TO_SPACE with its message.
  assert.equal(read({ type: "ADDED_TO_SPACE" }).kind, "mention");
});

test("other events, bots, slash commands and people without a Google Workspace domain are ignored with a reason", () => {
  const { message: _message, ...added } = mention;
  const withoutMessage = signed({ ...added, type: "ADDED_TO_SPACE" });
  assert.deepEqual(readGoogleChat(withoutMessage), { kind: "ignored", reason: "not_a_mention" });
  // Taken once by its type, space and time.
  assert.match(googleChatDeliveryId(withoutMessage) ?? "", /^ADDED_TO_SPACE\nspaces\/AAAAtestspace\n/);
  assert.deepEqual(read({ type: "CARD_CLICKED" }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ type: "REMOVED_FROM_SPACE" }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ user: { type: "BOT" } }), { kind: "ignored", reason: "from_a_bot" });
  assert.deepEqual(read({ message: { sender: { name: speaker, type: "BOT" } } }), { kind: "ignored", reason: "from_a_bot" });
  assert.deepEqual(read({ message: { slashCommand: { commandId: "1" } } }), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(read({ user: { domainId: undefined } }), { kind: "ignored", reason: "outside_installation" });
  // A space that admits other companies' people is refused whole, as Slack Connect is.
  assert.deepEqual(read({ space: { externalUserAllowed: true } }), { kind: "ignored", reason: "outside_installation" });
  assert.deepEqual(read({ message: { space: { name: space, externalUserAllowed: true } } }), { kind: "ignored", reason: "outside_installation" });
  assert.deepEqual(readGoogleChat({ headers: {}, rawBody: "not json" }), { kind: "ignored", reason: "unreadable" });
});

test("names that are not the Chat API's resource names, or that disagree, are incomplete", () => {
  for (const change of [{ user: { name: "users/app" } }, { user: { name: "someone@example.test" } }, { message: { sender: { name: "users/1", type: "HUMAN" } } },
    { space: { name: "spaces/../x" } }, { message: { name: "spaces/OTHER/messages/x" } }, { message: { thread: { name: "spaces/OTHER/threads/x" } } },
    { message: { createTime: "never" }, eventTime: "never" }, { user: { type: undefined } }] as Change[]) {
    assert.deepEqual(read(change), { kind: "ignored", reason: "incomplete" }, JSON.stringify(change));
  }
  // Without the token the project is not known.
  assert.deepEqual(readGoogleChat({ headers: {}, rawBody: JSON.stringify(mention) }), { kind: "ignored", reason: "incomplete" });
});
