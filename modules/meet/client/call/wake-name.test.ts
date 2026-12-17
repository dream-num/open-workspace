import assert from "node:assert/strict";
import { test } from "node:test";
import { addressedTask, listenForWakeName, type WakeDependencies } from "./wake-name.ts";

test("addressing an exact name starts a private task in the final utterance", () => {
  assert.equal(addressedTask("Robin", "Hey Robin, add my follow-up."), "add my follow-up.");
  assert.equal(addressedTask("Robin", "ROBIN: How is my calendar?"), "How is my calendar?");
  assert.equal(addressedTask("Robin", "That was the decision. Robin, prepare a deck."), "prepare a deck.");
  assert.equal(addressedTask("小宇", "那就这样，小宇，帮我安排明天的复盘。"), "帮我安排明天的复盘。");
  assert.equal(addressedTask("小宇", "那是小宇昨天发的文件。"), undefined);
  assert.equal(addressedTask("Robin", "Robinson replied"), undefined);
  assert.equal(addressedTask("Hart", "Hart's slides are ready"), undefined);
  assert.equal(addressedTask("Robin", "I said Robin, change my calendar"), undefined);
  assert.equal(addressedTask("A.B", "AxB open my calendar"), undefined);
  assert.equal(addressedTask("A.B", "A.B, open my calendar"), "open my calendar");
  assert.equal(addressedTask("\u5c0f\u5b87", "\u5c0f\u5b87\uff0c\u521b\u5efa\u65e5\u7a0b"), "\u521b\u5efa\u65e5\u7a0b");
  assert.equal(addressedTask("\u5c0f\u5b87", "\u5c0f\u5b87\u5e2e\u6211\u521b\u5efa\u65e5\u7a0b"), "\u5e2e\u6211\u521b\u5efa\u65e5\u7a0b");
});

test("only the current completed microphone turn can submit a private task once", () => {
  const turns: Parameters<WakeDependencies["capture"]>[0][] = [];
  const submissions: [string, string][] = [];
  let stopped = 0;
  const stop = listenForWakeName({
    name: "Robin", now: () => 0, waiting() {}, id: () => String(turns.length + 1),
    capture(events) { turns.push(events); return { stop() {}, cancel() { stopped++; } }; },
    async submit(id, text) { submissions.push([id, text]); }, phase() {}, failed: assert.fail,
  });
  turns[0].words("Hey Robin, premature request");
  turns[0].result("An ordinary conversation", "send");
  turns[1].result("Robin, forgotten draft", "review", undefined, true);
  turns[2].result("Robin, open my calendar", "send");
  turns[2].result("Robin, open my calendar", "send");
  assert.deepEqual(submissions, [["3", "open my calendar"]]);
  stop();
  turns[3].result("Robin, change my calendar", "send");
  assert.equal(stopped, 1);
  assert.equal(submissions.length, 1);
});

test("a wake name alone accepts only the next utterance begun before the window closes", () => {
  const turns: Parameters<WakeDependencies["capture"]>[0][] = [];
  const prompts: string[] = [];
  const waiting: boolean[] = [];
  let now = 100;
  const stop = listenForWakeName({
    name: "Robin", id: () => String(turns.length + 1), now: () => now,
    capture(events) { turns.push(events); return { stop() {}, cancel() {} }; },
    phase() {}, waiting: value => waiting.push(value), failed: assert.fail, async submit(_id, prompt) { prompts.push(prompt); },
  });
  turns[0].result("Hey Robin.", "send");
  now += 5_000;
  turns[1].meter(1, 0.1);
  now += 25_000;
  turns[1].result("Read today's events", "send");
  turns[2].result("Don't send this second sentence", "send");
  turns[3].result("Robin", "send");
  now += 10_001;
  turns[4].meter(1, 0.1);
  turns[4].result("I was speaking to someone else", "send");
  stop();
  assert.deepEqual(waiting, [true, false, true, false]);
  assert.deepEqual(prompts, ["Read today's events"]);
});

test("a late submission failure cannot stop a newer conversation turn", async () => {
  const turns: Parameters<WakeDependencies["capture"]>[0][] = [];
  const prompts: string[] = [];
  let failures = 0;
  const stop = listenForWakeName({
    name: "Robin", now: () => 0, id: () => String(turns.length + 1),
    capture(events) { turns.push(events); return { stop() {}, cancel() {} }; },
    submit(_id, prompt) { prompts.push(prompt); return prompts.length === 1 ? Promise.reject(Error("timeout")) : Promise.resolve(); },
    phase() {}, waiting() {}, failed() { failures++; },
  });
  turns[0].result("Robin, first task", "send");
  turns[1].result("Robin, second task", "send");
  await Promise.resolve();
  turns[2].result("Robin, third task", "send");
  stop();
  assert.equal(failures, 0);
  assert.deepEqual(prompts, ["first task", "second task", "third task"]);
});
