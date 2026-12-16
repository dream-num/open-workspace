import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatEvents, chatPlace, chatRoute, CONVERSATION, defaultEphemeralPolicy, effectiveMessageExpiry, hasLinks, INBOX,
  validateEphemeralTimers,
} from "./index.ts";
import { blocks, mentionsFit, mentionsIn } from "./text.ts";

test("a Chat link reopens the same conversation, thread and message, including reserved characters", () => {
  const conversation = "space/项目", thread = "$root:matrix.test", message = "answer?x=#1%";
  for (const link of [{ conversation }, { conversation, message }, { conversation, thread }, { conversation, thread, message }, { conversation, ask: "signed+agent/?&" }]) {
    assert.deepEqual(chatPlace(chatRoute(link)), { view: "conversation", ...link });
  }
  assert.equal(chatRoute({ conversation: "sales", message: "a/b" }), "/chat/c/sales/m/a%2Fb");
  assert.deepEqual(chatPlace("/chat/search?q=design+%26+QA&conversation=sales&sender=ada&after=2026-05-01"), {
    view: "search", query: "design & QA", conversation: "sales", sender: "ada", after: "2026-05-01", before: undefined,
  });
  assert.deepEqual(chatPlace("/chat/search?type=video&conversation=sales"), {
    view: "search", query: "", type: "video", conversation: "sales", sender: undefined, after: undefined, before: undefined,
  });
  assert.deepEqual(chatPlace("/chat/search?type=invalid"), {
    view: "search", query: "", conversation: undefined, sender: undefined, after: undefined, before: undefined,
  });
});

test("hasLinks classifies links using the canonical blocks parser and ignores code", () => {
  assert.equal(hasLinks("See https://example.com/docs for details"), true);
  assert.equal(hasLinks("Check `https://example.com/code` only"), false);
  assert.equal(hasLinks("```\nhttps://example.com/block\n```"), false);
  assert.equal(hasLinks("- Visit http://example.org/a"), true);
  assert.equal(hasLinks("Plain text without URLs"), false);
});

test("ephemeral expiry and timer validation clamp to earlier deadline and enforce bounds", () => {
  assert.equal(effectiveMessageExpiry({ unreadExpiresAt: 100_000, readTriggeredAt: 60_000, readSeconds: 30 }), 90_000);
  assert.equal(effectiveMessageExpiry({ unreadExpiresAt: 100_000, readTriggeredAt: 95_000, readSeconds: 30 }), 100_000);
  assert.equal(effectiveMessageExpiry({ unreadExpiresAt: 100_000 }), 100_000);
  assert.equal(effectiveMessageExpiry({}), undefined);
  assert.equal(validateEphemeralTimers(defaultEphemeralPolicy, 30, 86_400), undefined);
  assert.match(validateEphemeralTimers(defaultEphemeralPolicy, 1, 86_400) ?? "", /Read timer/);
  assert.match(validateEphemeralTimers(defaultEphemeralPolicy, 30, 10) ?? "", /Unread lifetime/);
});

const ref = (id: string) => ({ kind: "person" as const, id, resource: { workspace: "acme", type: CONVERSATION, id: "room" } });

test("picked names use UTF-16 ranges across emoji, newlines and repeated display names", () => {
  const text = "😀\n- @李🦉 and @李🦉";
  const picked = [{ ref: ref("first"), name: "李🦉" }, { ref: ref("second"), name: "李🦉" }, { ref: ref("gone"), name: "Ada" }];
  const mentions = mentionsIn(text, picked);
  assert.deepEqual(mentions, [{ ref: ref("first"), start: 5, length: 4 }, { ref: ref("second"), start: 14, length: 4 }]);
  assert.ok(mentionsFit(text, mentions));
  assert.equal(mentionsFit(text.slice(0, -1), mentions), false);
  assert.deepEqual(blocks(text, mentions), [
    { type: "paragraph", children: [{ type: "text", text: "😀" }] },
    { type: "list", ordered: false, items: [[
      { type: "mention", ref: ref("first"), text: "@李🦉" }, { type: "text", text: " and " }, { type: "mention", ref: ref("second"), text: "@李🦉" },
    ]] },
  ]);
});

test("a marked mention keeps its identity, and inline code displays names and URLs literally", () => {
  const text = "*Ask @Ada* about `https://example.com/<draft>`. See *https://example.com/docs*.";
  assert.deepEqual(blocks(text, [{ ref: ref("ada"), start: 5, length: 4 }]), [
    { type: "paragraph", children: [
      { type: "bold", children: [{ type: "text", text: "Ask " }, { type: "mention", ref: ref("ada"), text: "@Ada" }] },
      { type: "text", text: " about " }, { type: "code", text: "https://example.com/<draft>" }, { type: "text", text: ". See " },
      { type: "bold", children: [{ type: "link", href: "https://example.com/docs", text: "https://example.com/docs" }] }, { type: "text", text: "." },
    ] },
  ]);
});

test("a selected short name never claims the beginning of a different mention", () => {
  const ada = { ref: ref("ada"), name: "Ada" }, adam = { ref: ref("adam"), name: "Adam" }, adaLee = { ref: ref("ada-lee"), name: "Ada Lee" };
  const text = "@Adam then @Ada Lee, then @Ada.";
  for (const selection of [[ada, adam, adaLee], [adaLee, adam, ada]]) {
    assert.deepEqual(mentionsIn(text, selection), [
      { ref: ref("adam"), start: 0, length: 5 },
      { ref: ref("ada-lee"), start: 11, length: 8 },
      { ref: ref("ada"), start: 26, length: 4 },
    ]);
  }
  assert.deepEqual(mentionsIn("@Adam/@Ada_2/@Ada中/@Ada!", [ada]), [{ ref: ref("ada"), start: 19, length: 4 }]);
});

test("version 1 Chat events declare only change metadata and keep personal updates scoped to the inbox", () => {
  const events = Object.fromEntries(chatEvents.map(event => [event.type, event]));
  const personal = [
    "chat.emoji.changed",
    "chat.message.forwarded", "chat.message.starred", "chat.read.changed", "chat.notification.created", "chat.preference.changed",
    "chat.section.changed", "chat.membership.changed", "chat.invitation.created", "chat.invitation.responded", "chat.conversation.cleared",
  ];
  assert.equal(Object.keys(events).length, chatEvents.length);
  assert.deepEqual(chatEvents.filter(event => event.resource === INBOX).map(event => event.type).sort(), personal.sort());
  for (const event of chatEvents) {
    assert.equal(event.version, 1);
    assert.equal(event.resource, personal.includes(event.type) ? INBOX : CONVERSATION);
    assert.equal(event.data.additionalProperties, false);
  }
  const fields = (type: string) => Object.keys(events[type].data.properties as object).sort();
  assert.deepEqual(fields("chat.emoji.changed"), ["emoji", "status"]);
  assert.deepEqual(fields("chat.message.created"), ["conversation", "message", "sender", "thread"]);
  assert.deepEqual(fields("chat.message.edited"), ["conversation", "message", "thread"]);
  assert.deepEqual(fields("chat.message.removed"), ["by", "conversation", "kind", "message", "thread"]);
  assert.deepEqual(fields("chat.notification.created"), ["conversation", "message", "notification", "reason", "thread"]);
});

test("CHAT-010: only web links and named colors can create formatting", () => {
  const source = "[Guide](https://example.com/help)";
  assert.deepEqual(blocks("> " + source), [{ type: "paragraph", quote: "> ", children: [
    { type: "link", text: "Guide", href: "https://example.com/help", source },
  ] }]);
  assert.equal(hasLinks("> " + source), true);
  assert.equal(hasLinks("`" + source + "`"), false);
  for (const text of ["[Open](javascript:alert(1))", "[color=transparent]hidden[/color]", "UK R G B Y S"]) {
    assert.deepEqual(blocks(text), [{ type: "paragraph", children: [{ type: "text", text }] }]);
  }
});
