import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { appId, botUserId, channelConversation, mention, sentAt, serviceUrl, signed, speaker, tenantId } from "./fixtures.ts";
import { conversationAt, teamsConversation } from "./conversation.ts";
import { readTeams, teamsDeliveryId, teamsInstallation } from "./receive.ts";

const plain = (value: object): PlatformDelivery => ({ headers: {}, rawBody: JSON.stringify(value) });
const activity = (change: object) => plain({ ...mention, ...change });
const who = { platform: "teams", workspace: tenantId, user: speaker };

test("a mention of the bot in a channel names the app, the speaker by Entra object id and tenant, and the message to reply to", () => {
  const delivery = signed({ ...mention, from: { ...mention.from, role: "user", userPrincipalName: "claimed@example.test" } });
  assert.deepEqual(readTeams(delivery, botUserId), { kind: "mention", mention: {
    installation: appId, speaker: who, text: "@Workspace hello",
    conversation: teamsConversation(serviceUrl, channelConversation), thread: mention.id, deliveryId: channelConversation + "\n" + mention.id, sentAt,
  } });
  // An activity is named by its conversation and its id together.
  assert.equal(teamsDeliveryId(delivery), channelConversation + "\n" + mention.id);
  assert.notEqual(teamsDeliveryId(activity({ conversation: { ...mention.conversation, id: "19:other@thread.tacv2" } })), teamsDeliveryId(delivery));
  // The installation is the app the verified token was issued for.
  assert.equal(teamsInstallation(delivery), appId);
  assert.equal(teamsInstallation(plain(mention)), undefined);
});

test("the conversation carries its own service address, which is checked again when it is used", () => {
  const reference = teamsConversation(serviceUrl, channelConversation);
  assert.equal(reference, "https://smba.trafficmanager.net/amer/v3/conversations/19%3Atest-channel%40thread.tacv2%3Bmessageid%3D1800000000100");
  assert.deepEqual(conversationAt(reference), { service: serviceUrl, id: channelConversation });
  // A bare id is on the public cloud's global address.
  assert.deepEqual(conversationAt("19:abc@thread.tacv2"), { service: "https://smba.trafficmanager.net/teams/", id: "19:abc@thread.tacv2" });
  for (const refused of ["https://attacker.example.test/v3/conversations/x", "https://smba.trafficmanager.net/amer/v3/conversations/x/activities",
    "https://smba.trafficmanager.net/amer/v3/conversations/x?y=1", "http://smba.trafficmanager.net/amer/v3/conversations/x", " "]) {
    assert.equal(conversationAt(refused), undefined, refused);
  }
});

test("in a personal chat every message is for the bot; in a group chat only one that mentions it", () => {
  const personal = readTeams(activity({ conversation: { conversationType: "personal", tenantId, id: "a:personal" }, text: "summarize", entities: [] }), botUserId);
  assert.equal(personal.kind, "mention");
  if (personal.kind === "mention") assert.equal(personal.mention.text, "summarize");
  const group = { conversationType: "groupChat", tenantId, id: "19:group@thread.v2" };
  assert.deepEqual(readTeams(activity({ conversation: group, entities: [] }), botUserId), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(readTeams(activity({ conversation: group, entities: [{ type: "mention", text: "<at>Ada</at>", mentioned: { id: "29:ada", name: "Ada" } }] }), botUserId),
    { kind: "ignored", reason: "not_a_mention" });
  assert.equal(readTeams(activity({ conversation: group }), botUserId).kind, "mention");
});

test("what is not a person's message to the bot is ignored with its reason", () => {
  assert.deepEqual(readTeams(activity({ type: "messageUpdate" }), botUserId), { kind: "ignored", reason: "edited" });
  assert.deepEqual(readTeams(activity({ type: "conversationUpdate" }), botUserId), { kind: "ignored", reason: "not_a_mention" });
  assert.deepEqual(readTeams(activity({ from: { id: botUserId } }), botUserId), { kind: "ignored", reason: "from_a_bot" });
  assert.deepEqual(readTeams(activity({ from: { id: "29:x", role: "bot", aadObjectId: speaker } }), botUserId), { kind: "ignored", reason: "from_a_bot" });
  assert.deepEqual(readTeams(plain(mention)), { kind: "ignored", reason: "incomplete" });
  assert.deepEqual(readTeams({ headers: {}, rawBody: "[" }, botUserId), { kind: "ignored", reason: "unreadable" });
  for (const change of [{ from: { id: "29:x" } }, { recipient: { id: "28:another-app" } }, { conversation: { ...mention.conversation, tenantId: "other" } },
    { conversation: { ...mention.conversation, conversationType: "meeting" } }, { timestamp: "yesterday" }, { serviceUrl: "https://attacker.example.test/" },
    { text: undefined }, { id: undefined }, { channelData: {} }, { entities: "x" }]) {
    assert.deepEqual(readTeams(activity(change), botUserId), { kind: "ignored", reason: "incomplete" }, JSON.stringify(change));
  }
});
