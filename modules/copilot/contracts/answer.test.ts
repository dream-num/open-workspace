import assert from "node:assert/strict";
import { test } from "node:test";
import { answerBlock, answerText } from "./answer.ts";
import { spokenText } from "./speech.ts";

test("complete answer blocks keep editable lines and short distinct replies across copy and speech", () => {
  const draft = "```workspace-draft\r\nHello!\r\n\r\nCan we meet?\r\n```";
  const choices = "```workspace-choices\nMonday  \n\nFriday\n```";
  assert.deepEqual(answerBlock(draft), { kind: "draft", text: "Hello!\n\nCan we meet?" });
  assert.deepEqual(answerBlock(choices), { kind: "choices", options: ["Monday", "Friday"] });
  const code = "```js\nalert(1)\n```";
  const answer = [draft, choices, code].join("\n");
  assert.equal(answerText(answer), "Hello!\n\nCan we meet?\nMonday\nFriday\n" + code);
  assert.equal(spokenText(answer), "Hello!\nCan we meet?\nMonday\nFriday");
  const subject = "```workspace-draft\n**Room change**\n\nMeet at **3**.\n```";
  assert.equal(answerText(subject), "Room change\n\nMeet at **3**.");
  assert.equal(spokenText("```ts\n```\nStill here."), "Still here.");
});

test("an unfinished, unknown, empty or ambiguous block offers no controls", () => {
  for (const block of [
    "```workspace-draft\nStill writing", "```workspace-draft\n  \n```", "```workspace-approve\nSend\n```",
    "```workspace-choices\nOne\n```", "```workspace-choices\nOne\nOne \n```",
    "```workspace-choices\nOne\n" + "x".repeat(81) + "\n```",
    "```workspace-choices\nOne\nTwo\nThree\nFour\n```", "```workspace-draft extra\nText\n```",
  ]) {
    assert.equal(answerBlock(block), undefined);
    assert.equal(answerText(block), block);
  }
});
