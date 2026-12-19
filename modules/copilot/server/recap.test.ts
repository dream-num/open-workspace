import assert from "node:assert/strict";
import { test } from "node:test";
import { repeatedTopic } from "./recap.ts";

test("a recap can quote identical statements but cannot discard a new fact or a substantive reply", () => {
  const topic = "Customer renewals for March.";
  const turns = [1, 2].map(i => ({ prompt: "Record " + i + ": " + (topic + " ").repeat(10) + "Customer ren", answer: "Noted." }));
  const summary = { prompt: "Summarize the above.", answer: topic };
  assert.equal(repeatedTopic([...turns, summary]), topic);
  assert.equal(repeatedTopic([...turns, { ...summary, answer: "Revenue doubled." }]), undefined);
  for (const prompt of [topic + " Except Friday.", topic + " Costs fell.", "Another topic."]) {
    assert.equal(repeatedTopic([...turns, { prompt, answer: "OK" }]), undefined);
  }
  assert.equal(repeatedTopic([...turns, { prompt: topic, answer: "Here are the actual figures." }]), undefined);
});
