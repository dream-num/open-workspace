import assert from "node:assert/strict";
import { test } from "node:test";
import { actConditionProblems, selectCapabilityActs } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { chatFor } from "./testing-setup.ts";

test("Chat grants posting a file link separately from sharing the file", () => {
  const { registry } = chatFor("", {}, { calls: {
    async available() { return { state: "ready" }; },
    async start() { throw new Error("Reading the catalog must not start a call."); },
  } });
  const definitions = registry.definitions();
  for (const { id, input, acts } of definitions) {
    assert.ok(acts?.length, id);
    assert.deepEqual(actConditionProblems(acts, input), [], id);
    for (const { act, resource, undo } of acts) {
      assert.ok(isGrantAct(act), id);
      assert.ok(isGrantResourceKind(resource), id);
      if (undo) assert.equal(definitions.find(entry => entry.id === undo)?.kind, "command", id);
    }
  }
  const acts = (id: string) => definitions.find(entry => entry.id === id)?.acts;
  for (const id of ["chat.conversation.join", "chat.reaction.add", "chat.reaction.remove"]) {
    assert.equal(acts(id)?.[0].undo, undefined, id);
  }
  const send = acts("chat.message.send");
  const quote = { act: "read", resource: "chat.message", target: "quote", when: "quote" };
  const post = { act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people"], undo: "chat.message.remove", unless: "thread" };
  const reply = { act: "reply", resource: "chat.thread", target: "thread", reaches: ["people"], undo: "chat.message.remove", when: "thread" };
  assert.deepEqual(selectCapabilityActs(send, {}), [post]);
  // A reply asks for its thread alone, so an item on one thread covers replying there (AGP-085).
  assert.deepEqual(selectCapabilityActs(send, { thread: "parent" }), [reply]);
  assert.deepEqual(selectCapabilityActs(send, { quote: "source" }), [quote, post]);
  assert.deepEqual(selectCapabilityActs(send, { quote: "source", thread: "parent" }), [quote, reply]);
  // A voice message into a thread is a reply there too; reading, replying and adding members are apart (AGP-025).
  assert.deepEqual(acts("chat.voice.send"), [
    quote,
    { act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people", "outside"], undo: "chat.message.remove" },
    reply,
    { act: "spend", resource: "models.use" },
  ]);
  const list = acts("chat.message.list");
  assert.deepEqual(selectCapabilityActs(list, {}), [{ act: "read", resource: "chat.conversation", target: "conversation", unless: "thread" }]);
  assert.deepEqual(selectCapabilityActs(list, { thread: "root" }), [{ act: "read", resource: "chat.thread", target: "thread", when: "thread" }]);
  assert.deepEqual(acts("chat.member.add"), [{ act: "add_member", resource: "chat.conversation", target: "conversation", reaches: ["people"] }]);
  const create = acts("chat.conversation.create");
  assert.deepEqual(selectCapabilityActs(create, { kind: "space", name: "Plans" }).map(entry => entry.act), ["create"]);
  assert.deepEqual(selectCapabilityActs(create, { kind: "group", people: ["bob", "eve"] }).map(entry => entry.act), ["create", "add_member"]);
  assert.deepEqual(acts("chat.file.grant"), [{ act: "share", resource: "drive.file", reaches: ["people"] }]);
  assert.equal(acts("chat.call.start")?.[0].act, "host");
  assert.deepEqual(acts("chat.notification.list"), [{ act: "read", resource: "notifications.notification" }]);
  assert.deepEqual(acts("chat.notification.get"), [{ act: "read", resource: "notifications.notification", target: "notification" }]);
});
