import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailThread } from "@open-workspace/mail-contracts";
import { formatThreadDigest, mergeBusy, repeatedThreadSentence } from "./ai.ts";

test("mergeBusy handles empty, zero-length, inverted, and overlapping intervals safely", () => {
  assert.deepEqual(mergeBusy([]), []);
  assert.deepEqual(mergeBusy([{ start: 1000, end: 1000 }]), []);
  assert.deepEqual(mergeBusy([{ start: 2000, end: 1000 }, { start: 500, end: 500 }]), []);
  assert.deepEqual(
    mergeBusy([
      { start: 300, end: 300 },
      { start: 200, end: 400 },
      { start: 100, end: 250 },
      { start: 500, end: 600 },
      { start: 600, end: 700 },
    ]),
    [
      { start: 100, end: 400 },
      { start: 500, end: 700 },
    ],
  );
});

test("mail digests fold adjacent copies without losing positions or changing recipients", () => {
  const first = { from: "a", to: ["b"], subject: "Sales", text: "Approved" };
  const messages = [first, first, { ...first, to: ["c"] }, first, { ...first, text: "Revised" }];
  const digest = formatThreadDigest({ messages } as unknown as MailThread);
  assert.match(digest, /\[#1-#2\] From: a \| To: b/);
  assert.match(digest, /\[#3\] From: a \| To: c/);
  assert.match(digest, /\[#4\] From: a \| To: b/);
  assert.match(digest, /\[#5\].*\nRevised/);
  assert.equal(digest.match(/Same excerpt as #1/g)?.length, 2);
});

test("verbatim summaries require a full thread of the same repeated body", () => {
  const sentence = "Sales and project progress. ";
  const first = { subject: "Review", text: sentence.repeat(12) };
  const read = (change: object) => repeatedThreadSentence({ messages: [first, { ...first, ...change }] } as unknown as MailThread);
  assert.equal(read({}), sentence.trim());
  assert.equal(read({ subject: "Other" }), undefined);
  assert.equal(read({ text: first.text + "Approval is pending." }), undefined);
  assert.equal(read({ attachments: [{ name: "Report" }] }), undefined);
});
