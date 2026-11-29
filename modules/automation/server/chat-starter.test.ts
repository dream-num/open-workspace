import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import { chatMessageCreated } from "@open-workspace/automation-contracts/chat";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { chatMessageStarter } from "./chat-starter.ts";

test("a Chat starter filters only a current reader's message and checks structured app mentions", async () => {
  const actor: ExecutionContext = { workspace: "org", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read"], channel: "automation", requestId: "request" };
  const definition: FlowDocument = {
    document: { dsl: flowDslVersion, namespace: "org", name: "quotes", version: "1.0.0", metadata: { chatMessage: { contains: "quote", mention: "sales" } } },
    schedule: { on: { one: { with: { type: chatMessageCreated, data: { conversation: "orders" } } } } }, do: [],
  };
  const event: EventEnvelope = { specversion: "1.0", id: "event", type: chatMessageCreated, source: "/chat", time: new Date(0).toISOString(),
    workspace: actor.workspace, module: "chat", typeversion: 1, datacontenttype: "application/json", requestid: "req", correlationid: "chain", actorkind: "person", actorid: "sender",
    data: { conversation: "orders", message: "message", sender: "sender" } };
  let role: WorkspaceRole | undefined = "member", encrypted = false, mention = "other", unavailable = false;
  const reads: string[] = [];
  const starter = chatMessageStarter({ async execute(id, input, asking) {
    assert.equal(asking.actor.id, actor.actor.id);
    reads.push(id);
    if (id === "chat.conversation.get") return { encrypted };
    assert.deepEqual(input, { conversation: "orders", message: "message" });
    assert.equal(asking.role, role);
    return { text: "QUOTE for @sales", mentions: [{ ref: { kind: "connector", id: mention } }], unavailable };
  } }, { of: async () => role ? [{ id: "org", name: "Org", role }] : [] });
  assert.deepEqual(await starter.verify(actor, definition), []);
  assert.equal(await starter.accepts(actor, definition, event), false);
  mention = "sales";
  assert.equal(await starter.accepts(actor, definition, event), true);
  unavailable = true;
  await assert.rejects(starter.accepts(actor, definition, event), /not returned/);
  encrypted = true;
  assert.equal((await starter.verify(actor, definition))[0].code, "chat_encrypted");
  reads.length = 0;
  assert.equal(await starter.accepts(actor, definition, event), false);
  assert.deepEqual(reads, ["chat.conversation.get"]);
  role = undefined;
  reads.length = 0;
  assert.equal(await starter.accepts(actor, definition, event), false);
  assert.deepEqual(reads, []);
});
