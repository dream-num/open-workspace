import assert from "node:assert/strict";
import { test } from "node:test";
import { threadSource } from "./mail-conversation.ts";
import { selectedConversationSummary } from "./conversation-summary.ts";

test("the chronological summary omits delivery metadata and only elides an entire known quoted body", () => {
  const original = "Supply list\nSecond line.";
  const quotation = "\n\nOn Monday, Ada wrote:\n> Supply list\n> Second line.";
  const mail = (text: string) => ({ from: "ada@example.test", text, bcc: ["private@example.test"], id: "native-only" });
  const texts = [original, "Friday." + quotation, "Background." + quotation + "\n> Different text.",
    "Forwarded.\n\nOn Sunday, Sam wrote:\n> Separate message."];
  const summary = selectedConversationSummary(threadSource);
  const receipt = summary.capture({ subject: "Delivery", messages: texts.map(mail) }, 16_000);
  assert.doesNotMatch(receipt.text, /Delivery|Supply list|example/);
  const projected = JSON.parse(summary.parts(1).parts[0]);
  assert.deepEqual(projected, { subject: "Delivery", messages: [original, "Friday.", texts[2], texts[3]].map(text => ({ from: "ada@example.test", text })) });
  assert.throws(() => summary.capture({ subject: "Delivery", messages: [mail(original), { from: "ada@example.test" }] }, 16_000));
});

test("a long body keeps its identity, exact characters and final update across complete bounded parts", () => {
  const text = ('A\n"😀"' + "\u0001").repeat(80) + "The final date is Friday.";
  const input = { subject: "Receipts", messages: [{ from: "one", text }, { from: "two", text: "Received." }] };
  const summary = selectedConversationSummary(threadSource);
  summary.capture(input, 140);
  assert.throws(() => summary.parts(1), /too long to summarize in full/);
  summary.capture(input, 140);
  const chunks = summary.parts(50).parts;
  assert.throws(() => summary.parts(50), /was not read/);
  assert.ok(chunks.length > 2 && chunks.every(chunk => chunk.length <= 140));
  const rows = chunks.flatMap(chunk => JSON.parse(chunk).messages);
  assert.equal(rows.filter(row => row.message === 1).map(row => row.text).join(""), text);
  assert.deepEqual(rows.at(-1), { message: 2, from: "two", text: "Received." });
  assert.ok(rows.every(row => !/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u.test(row.text)));
});

test("an exact one-part input stays whole while an extra code unit needs a second complete part", () => {
  const summary = selectedConversationSummary(threadSource), from = "a", subject = "s";
  const source = (text: string) => ({ subject, messages: [{ from, text }] });
  const text = "x".repeat(150), limit = JSON.stringify(source(text)).length;
  summary.capture(source(text), limit);
  assert.deepEqual(summary.parts(1).parts, [JSON.stringify(source(text))]);
  summary.capture(source(text + "y"), limit);
  assert.throws(() => summary.parts(1), /too long/);
  summary.capture(source(text + "y"), limit);
  assert.equal(summary.parts(2).parts.flatMap(part => JSON.parse(part).messages).map(item => item.text).join(""), text + "y");
});
