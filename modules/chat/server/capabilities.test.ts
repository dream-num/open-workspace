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
  const post = { act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people"], undo: "chat.message.remove" };
  const reply = { act: "reply", resource: "chat.thread", target: "thread", reaches: ["people"], undo: "chat.message.remove", when: "thread" };
  assert.deepEqual(selectCapabilityActs(send, {}), [post]);
  assert.deepEqual(selectCapabilityActs(send, { thread: "parent" }), [post, reply]);
  // A voice message into a thread is a reply there too; reading, replying and adding members are apart (AGP-025).
  assert.deepEqual(acts("chat.voice.send"), [
    { act: "post", resource: "chat.conversation", target: "conversation", reaches: ["people", "outside"], undo: "chat.message.remove" },
    reply,
    { act: "spend", resource: "models.use" },
  ]);
  assert.deepEqual(acts("chat.message.list"), [{ act: "read", resource: "chat.conversation", target: "conversation" }]);
  assert.deepEqual(acts("chat.member.add"), [{ act: "add_member", resource: "chat.conversation", target: "conversation", reaches: ["people"] }]);
  const create = acts("chat.conversation.create");
  assert.deepEqual(selectCapabilityActs(create, { kind: "space", name: "Plans" }).map(entry => entry.act), ["create"]);
  assert.deepEqual(selectCapabilityActs(create, { kind: "group", people: ["bob", "eve"] }).map(entry => entry.act), ["create", "add_member"]);
  assert.deepEqual(acts("chat.file.grant"), [{ act: "share", resource: "drive.file", reaches: ["people"] }]);
  assert.equal(acts("chat.call.start")?.[0].act, "host");
  assert.deepEqual(acts("chat.notification.list"), [{ act: "read", resource: "notifications.notification" }]);
  assert.deepEqual(acts("chat.notification.get"), [{ act: "read", resource: "notifications.notification", target: "notification" }]);
});
