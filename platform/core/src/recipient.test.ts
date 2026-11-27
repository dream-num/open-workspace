import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { CAPABILITY_ID } from "./capability.ts";
import {
  chatTargetSchema, forwardingRuleSchema, recipientCapabilities, recipientRefSchema, recipientSchema, recipientSection, recipientSections,
  targetAbilities, targetName, webhookAbilities, type ChatTarget, type ForwardingRule, type Recipient,
} from "./recipient.ts";

const ajv = new Ajv();
const slack: ChatTarget = {
  id: "t-sales", platform: "slack", connection: "app", kind: "conversation",
  display: { platform: "Slack", workspace: "Univer", conversation: "#sales" },
  can: { post: true, threadReply: true, edit: true, mentions: true, ordinaryMessages: false, directMessages: true, files: true },
};
const feishu: ChatTarget = { id: "t-feishu", platform: "feishu", connection: "webhook", kind: "conversation", display: { platform: "Feishu", conversation: "Sales" }, can: { ...webhookAbilities } };

test("a target is shown by names and says what it can do, and a webhook only sends (BRG-002, BRG-003, BRG-005)", () => {
  const valid = ajv.compile(chatTargetSchema);
  assert.equal(valid(slack), true, JSON.stringify(valid.errors));
  assert.equal(valid(feishu), true, JSON.stringify(valid.errors));
  assert.equal(targetName(slack.display), "Univer Slack · #sales");
  assert.equal(targetName(feishu.display), "Feishu · Sales");
  assert.deepEqual(targetAbilities.filter((ability) => webhookAbilities[ability]), ["post"]);
  // Nothing beyond names: no address, secret or platform id is part of a target as people and programs read it.
  assert.equal(valid({ ...feishu, webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/x" }), false);
  assert.equal(valid({ ...slack, display: { ...slack.display, channelId: "C123" } }), false);
  assert.equal(valid({ ...slack, connection: "email" }), false);
  assert.equal(valid({ ...slack, can: { post: true } }), false, "every ability is said");
});

test("a recipient is named by kind, and the picker shows each in its section (BRG-011, BRG-012)", () => {
  const ref = ajv.compile(recipientRefSchema);
  for (const value of [{ kind: "me" }, { kind: "me", target: "t-feishu-me" }, { kind: "member", id: "grace" }, { kind: "conversation", id: "c1" }, { kind: "target", id: "t-sales" }, { kind: "outsidePerson", id: "p1" }]) {
    assert.equal(ref(value), true, JSON.stringify([value, ref.errors]));
  }
  assert.equal(ref({ kind: "member" }), false, "a member is named by id");
  assert.equal(ref({ kind: "me", id: "grace" }), false, "Me names nobody else");
  assert.equal(ref({ kind: "group", id: "g" }), false);

  const shown = ajv.compile(recipientSchema);
  const recipients: Recipient[] = [
    { kind: "me", name: "Ada" },
    { kind: "me", id: "t-feishu-me", name: "Ada", target: { ...feishu, id: "t-feishu-me", kind: "person", display: { platform: "Feishu", conversation: "Ada" }, can: { ...webhookAbilities, directMessages: true } } },
    { kind: "member", id: "grace", name: "Grace", detail: "grace@example.com", external: true },
    { kind: "conversation", id: "c1", name: "Launch", conversationKind: "space", memberCount: 12 },
    { kind: "target", id: "t-sales", name: targetName(slack.display), target: slack, unavailable: { why: "encrypted", reason: "An encrypted conversation's messages stay in the workspace." } },
    { kind: "outsidePerson", id: "p1", name: "Lin", account: "lin@partner.example" },
  ];
  for (const recipient of recipients) assert.equal(shown(recipient), true, JSON.stringify([recipient, shown.errors]));
  assert.equal(shown({ kind: "member", id: "grace" }), false, "a recipient is shown with a name");
  assert.equal(shown({ kind: "member", id: "grace", name: "Grace", email: "x" }), false);
  assert.deepEqual(recipients.map(recipientSection), ["me", "me", "inside", "inside", "outsideConversations", "outsidePeople"]);
  assert.deepEqual([...recipientSections], ["me", "inside", "outsideConversations", "outsidePeople"]);
});

test("a rule names its source, recipients, direction, state and fields (BRG-030 to BRG-033, BRG-043)", () => {
  const valid = ajv.compile(forwardingRuleSchema);
  const rule: ForwardingRule = {
    id: "r1", source: { conversation: "c1" }, recipients: [{ kind: "target", id: "t-sales" }, { kind: "me" }], direction: "one-way", state: "active",
    fields: ["text", "author", "link"], createdBy: "ada", createdAt: 1, changedAt: 2,
  };
  assert.equal(valid(rule), true, JSON.stringify(valid.errors));
  assert.equal(valid({ ...rule, state: "stopped", stopped: { why: "encrypted", reason: "The conversation became encrypted." }, flow: "f1" }), true, JSON.stringify(valid.errors));
  assert.equal(valid({ ...rule, recipients: [] }), false, "a rule sends somewhere");
  assert.equal(valid({ ...rule, direction: "both" }), false);
  assert.equal(valid({ ...rule, fields: ["amount"] }), false, "only a message's own fields leave");
  assert.equal(valid({ ...rule, fields: ["text", "text"] }), false);
});

test("chat.recipient.search takes what the picker and programs send, and refuses the rest", () => {
  const { search } = recipientCapabilities;
  assert.ok(CAPABILITY_ID.test(search.id));
  assert.equal(search.module, "chat");
  const input = ajv.compile(search.input);
  assert.equal(input({}), true);
  assert.equal(input({ query: "gr", kinds: ["me", "member", "conversation"], from: "c1", limit: 50 }), true);
  assert.equal(input({ kinds: ["group"] }), false);
  assert.equal(input({ limit: 51 }), false);
  assert.equal(input({ workspace: "other" }), false, "the organization is the caller's, never an input");
  const output = ajv.compile(search.output);
  assert.equal(output({ results: [{ kind: "me", name: "Ada" }], more: false }), true);
  assert.equal(output({ results: [{ kind: "me" }], more: false }), false);
});
