import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatEmoji, ChatEmojiList, ChatMessage, ConversationView } from "@open-workspace/chat-contracts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

// Two one-pixel frames. Round-trip both image descriptors and the delay between them.
const frame = "21f904000a0000002c0000000001000100000202440100";
const content = Buffer.from("47494638396101000100800000000000ffffff" + frame + frame.replace("4401", "4c01") + "3b", "hex").toString("base64");

test("organization emoji respect upload, review and removal across messages, reactions and image reads", async () => {
  const { call, chat, settingsValues, of } = chatFor(homeserver.url);
  const owner = as("ada");
  const member = as("bob");
  const other = as("grace");
  const input = { name: "hi_team", content };
  const token = ":org_hi_team:";
  const upload = () => call<ChatEmoji>("chat.emoji.upload", input, member);
  const list = () => call<ChatEmojiList>("chat.emoji.list", {}, other);
  await assert.rejects(upload(), { code: "forbidden" });
  settingsValues["chat.emojiUploads"] = true;
  await assert.rejects(call("chat.emoji.upload", input, as("hedy")), { code: "forbidden" });
  await assert.rejects(call("chat.emoji.upload", { ...input, content: "PHN2Zy8+" }, member), { code: "invalid_input" });
  const oversized = Buffer.from(content, "base64");
  oversized.writeUInt16LE(1025, 6);
  await assert.rejects(call("chat.emoji.upload", { ...input, content: oversized.toString("base64") }, member), { code: "invalid_input" });
  const tooLarge = Buffer.alloc(256 * 1024 + 1).toString("base64");
  await assert.rejects(call("chat.emoji.upload", { ...input, content: tooLarge }, member), { code: "invalid_input" });
  const pending = await upload();
  const review = { id: pending.id, action: "approve" };
  assert.equal(pending.status, "pending");
  assert.deepEqual((await list()).items, []);
  assert.deepEqual((await call<ChatEmojiList>("chat.emoji.list", {}, owner)).items, [pending]);
  assert.equal(await chat.emoji.read("acme", input.name, "grace", false, pending.id), undefined);
  assert.equal((await chat.emoji.read("acme", input.name, "ada", true, pending.id))?.bytes.toString("base64"), content);
  await assert.rejects(call("chat.admin.emoji.review", review, member), { code: "forbidden" });
  const room = await call<ConversationView>("chat.conversation.create", { kind: "space", name: "Emoji", people: ["grace"] }, member);
  const send = (text: string) => call<ChatMessage>("chat.message.send", { conversation: room.id, text }, member);
  const first = await send(":blob_joy:");
  const reaction = { conversation: room.id, message: first.id, emoji: token };
  await assert.rejects(send(token), { code: "invalid_input" });
  await assert.rejects(send("- *" + token + "*"), { code: "invalid_input" });
  for (const literal of ["`" + token + "`", "```\n" + token + "\n```", "https://example.org/" + token + "/docs"]) {
    assert.equal((await send(literal)).text, literal);
  }
  await assert.rejects(call("chat.reaction.add", reaction, other), { code: "invalid_input" });
  await call("chat.admin.emoji.review", review, owner);
  assert.equal((await list()).items[0].status, "approved");
  assert.equal(await chat.emoji.read("other", input.name, "ada", true), undefined);
  assert.equal((await chat.emoji.read("acme", input.name, "grace", false))?.mediaType, "image/gif");
  assert.equal((await send(token)).text, token);
  assert.equal((await call<ChatEmojiList>("chat.emoji.list", {}, { ...other, channel: "mcp" })).items[0].name, input.name);
  const reacted = await call<ChatMessage>("chat.reaction.add", reaction, { ...other, channel: "mcp" });
  assert.equal(reacted.reactions[0].emoji, token);
  assert.equal(await chat.emoji.available("acme", token), true);
  assert.equal(await chat.emoji.available("other", token), false);
  await call("chat.admin.emoji.review", { ...review, action: "remove" }, owner);
  assert.equal(await chat.emoji.read("acme", input.name, "grace", false), undefined);
  assert.equal(await chat.emoji.available("acme", token), false);
  await call("chat.reaction.remove", reaction, other);
  await assert.rejects(upload(), { code: "conflict" });
  assert.equal(of("chat.emoji.changed").length, 3);
});

test("rejection frees an unpublished name and new submissions follow the current review switch", async () => {
  const { call, settingsValues } = chatFor(homeserver.url, { "chat.emojiUploads": true });
  const upload = () => call<ChatEmoji>("chat.emoji.upload", { name: "hello", content }, { ...as("bob"), channel: "mcp" });
  const item = await upload();
  await call("chat.admin.emoji.review", { id: item.id, action: "reject" }, as("ada"));
  settingsValues["chat.emojiReview"] = false;
  assert.equal((await upload()).status, "approved");
});
