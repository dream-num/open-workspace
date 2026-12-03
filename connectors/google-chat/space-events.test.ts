import assert from "node:assert/strict";
import { test } from "node:test";
import { googleChatSpaces } from "./conversations.ts";
import { domainId, projectNumber, space, speaker, thread } from "./fixtures.ts";
import { googleSpaceEvents } from "./space-events.ts";

const at = "2026-11-30T17:59:00.123456Z";
const human = (id: string) => ({ name: space + "/messages/" + id, text: "Private group text", createTime: at, sender: { name: speaker, type: "HUMAN", domainId }, space: { name: space }, thread: { name: thread } });
const response = (body: object) => ({ status: 200, body: JSON.stringify(body) });
test("each Google batch item has its own stable identity, and only this space's ordinary human text is eligible", () => {
  const dto = (change: string, messages: object[]) => ({ name: space + "/spaceEvents/ABC-1", eventType: "google.workspace.chat.message.v1.batch" + change,
    eventTime: at, ["messageBatch" + change + "EventData"]: { messages: messages.map(message => ({ message })) } });
  const read = (events: object[]) => {
    const result = googleSpaceEvents.read(response({ spaceEvents: events }), space, projectNumber, { domainId });
    assert.ok("events" in result); return result.events;
  };
  const made = read([dto("Created", [human("one"), human("two"), { ...human("three"), threadReply: true }, human(".."),
    { ...human("four"), privateMessageViewer: { name: speaker } }, { ...human("five"), space: { name: "spaces/elsewhere" } }])]);
  assert.equal(new Set(made.map(e => e.id)).size, 3);
  assert.deepEqual(made.map(e => e.message.message), ["one", "two", "three"].map(id => space + "/messages/" + id));
  assert.equal(made[2]!.threadName, thread);
  const [edit] = read([dto("Updated", [{ ...human("one"), lastUpdateTime: at }])]);
  assert.ok(edit?.message.change === "edit"); assert.equal(edit.message.sequence, Date.parse(at) * 1000 + 456);
  const [remove] = read([dto("Deleted", [{ name: human("one").name }])]);
  assert.ok(remove?.message.change === "remove"); assert.equal(remove.message.text, "");
  const api = googleSpaceEvents.currentText!;
  for (const falseBody of [{ ...human("one"), name: human("two").name }, { ...human("one"), sender: { name: speaker, type: "BOT" } },
    { ...human("one"), privateMessageViewer: { name: speaker } }, { ...human("one"), deleteTime: at }]) {
    assert.deepEqual(api.read(response(falseBody), space, human("one").name, speaker, { domainId }), {});
  }
  assert.equal(api.get(space, space + "/messages/..").kind, "unsupported");
  assert.ok(!googleChatSpaces.pairedText!.acceptsMessage("spaces/elsewhere/messages/copy", space));
  assert.ok(!googleChatSpaces.link("https://example.test/room/" + space.slice(7)));
});
