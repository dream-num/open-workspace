import assert from "node:assert/strict";
import { test } from "node:test";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { chatFor } from "./testing-setup.ts";

test("Chat grants posting a file link separately from sharing the file", () => {
  const { registry } = chatFor("", {}, { calls: {
    async available() { return { state: "ready" }; },
    async start() { throw new Error("Reading the catalog must not start a call."); },
  } });
  const definitions = registry.definitions();
  for (const { id, acts } of definitions) {
    assert.ok(acts, id);
    assert.ok(isGrantAct(acts.act), id);
    assert.ok(isGrantResourceKind(acts.resource), id);
  }
  const acts = (id: string) => definitions.find(entry => entry.id === id)?.acts;
  assert.deepEqual(acts("chat.message.send"), { act: "post", resource: "chat.conversation", reaches: ["people"], undo: "chat.message.remove" });
  assert.deepEqual(acts("chat.file.grant"), { act: "share", resource: "drive.file", reaches: ["people"] });
  assert.equal(acts("chat.call.start")?.act, "host");
});
