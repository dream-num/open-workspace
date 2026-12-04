import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import type { PlainDate } from "./localization.ts";
import {
  asksToTrackTodo, extractDeterministicCommitment, isCheckMarkEmoji, isDoneReply, looksLikeCommitment,
  parseCommitmentDueDate, spaceIdOfTodoList, spaceTodoListId, todoListSubjectSchema,
} from "./space-todos.ts";

const ajv = new Ajv();

test("space to-do list ids round-trip cleanly and conversation subjects validate", () => {
  const id = spaceTodoListId("space-sales");
  assert.equal(id, "space:space-sales");
  assert.equal(spaceIdOfTodoList(id), "space-sales");
  assert.equal(spaceIdOfTodoList("primary:ada"), undefined);
  assert.equal(spaceIdOfTodoList("space:"), undefined);

  const validate = ajv.compile(todoListSubjectSchema);
  assert.equal(validate({ kind: "user", id: "ada" }), true);
  assert.equal(validate({ kind: "group", id: "sales" }), true);
  assert.equal(validate({ kind: "chat.conversation", id: "space-sales" }), true);
  assert.equal(validate({ kind: "mail.mailbox", id: "m1" }), false);
});

test("commitment rules filter questions out and extract English and Chinese promises with dates (AGH-230, HAT-84)", () => {
  const wed = "2026-12-02" as PlainDate;
  assert.equal(looksLikeCommitment("What is the refund policy?"), false);
  assert.equal(looksLikeCommitment("I'll send the quote on Friday"), true);
  assert.equal(looksLikeCommitment("我周五发报价单"), true);

  assert.deepEqual(extractDeterministicCommitment("I'll send the quote on Friday", wed), {
    title: "Send the quote", due: "2026-12-04",
  });
  assert.deepEqual(extractDeterministicCommitment("I will prepare the slides by tomorrow", wed), {
    title: "Prepare the slides", due: "2026-12-03",
  });
  assert.deepEqual(extractDeterministicCommitment("I'll update the report by 2026-12-10", wed), {
    title: "Update the report", due: "2026-12-10",
  });
  assert.equal(parseCommitmentDueDate("next Monday", wed), "2026-12-14");
  assert.equal(parseCommitmentDueDate("周五发", wed), "2026-12-04");
  assert.equal(parseCommitmentDueDate("下周一发", wed), "2026-12-14");
});

test("check-mark reactions and completion replies match only affirmative completion signals (AGH-234)", () => {
  for (const emoji of ["\u2705", "\u2714\uFE0F", "\u2714", "\u2611\uFE0F", "\u2713"]) assert.equal(isCheckMarkEmoji(emoji), true, emoji);
  assert.equal(isCheckMarkEmoji("\u{1F44D}"), false);
  assert.equal(isDoneReply("Done!"), true);
  assert.equal(isDoneReply("已完成"), true);
  assert.equal(isDoneReply("Not done yet"), false);
  assert.equal(isDoneReply("Is it done?"), false);
  assert.equal(asksToTrackTodo("@Mochi track this as a to-do"), true);
  assert.equal(asksToTrackTodo("记一下这个待办"), true);
  assert.equal(asksToTrackTodo("Good morning"), false);
});
