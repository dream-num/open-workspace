import assert from "node:assert/strict";
import { test } from "node:test";
import { summarySource } from "./mail-conversation.ts";

test("the chronological summary omits delivery metadata and only elides an entire known quoted body", () => {
  const original = "Supply list\nSecond line.";
  const quotation = "\n\nOn Monday, Ada wrote:\n> Supply list\n> Second line.";
  const mail = (text: string) => ({ from: "ada@example.test", text, bcc: ["private@example.test"], id: "native-only" });
  const texts = [original, "Friday." + quotation, "Background." + quotation + "\n> Different text.",
    "Forwarded.\n\nOn Sunday, Sam wrote:\n> Separate message."];
  const projected = JSON.parse(summarySource({ subject: "Delivery", messages: texts.map(mail) }, 16_000).text);
  assert.deepEqual(projected, { subject: "Delivery", messages: [original, "Friday.", texts[2], texts[3]].map(text => ({ from: "ada@example.test", text })) });
  assert.throws(() => summarySource({ subject: "Delivery", messages: [mail(original), { from: "ada@example.test" }] }, 16_000));
});

test("the whole projected thread fits the budget or no source text is exposed", () => {
  const source = { subject: "Receipts", messages: [{ from: "ada@example.test", text: "Private beginning and private ending." }] };
  const complete = summarySource(source, 16_000);
  assert.deepEqual(summarySource(source, complete.text.length), complete);
  const refused = summarySource(source, complete.text.length - 1);
  assert.ok(refused.isError && refused.terminal);
  assert.match(refused.text, /too long to summarize in full/);
  assert.doesNotMatch(refused.text, /Receipts|Private|example\.test/);
});
