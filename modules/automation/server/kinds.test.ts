import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import { dataKinds, notAllowed } from "./kinds.ts";

const head = { dsl: flowDslVersion, namespace: "default", name: "kinds", version: "1.0.0" } as const;
const exported = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });

test("the kinds of data a step would send are where its values come from: the modules of the steps and the event it reads", () => {
  const flow: FlowDocument = {
    document: head, schedule: { on: { one: { with: { type: "mail.message.received" } } } },
    do: [
      { read: { call: "drive.file.get:1@default", with: { id: "f1" }, export: exported("read") } },
      { rows: { call: "office.sheet.range.read:1@default", with: { id: "s1" }, export: exported("rows") } },
      { earlier: { call: "automation.connection.call:1@default", with: { connection: "c1", operation: "lookup" }, export: exported("earlier") } },
      { picked: { set: { name: "${ $context.read.name }", fixed: "the flow's own text" }, export: exported("picked") } },
      { each: { for: { in: "${ $context.rows.values }", each: "row", at: "n" }, do: [
        { send: { call: "automation.connection.call:1@default", with: { connection: "c1", operation: "orders.create", body: { row: "${ $row }", position: "${ $n }" } } } },
      ] } },
      { tell: { call: "automation.connection.call:1@default", with: { connection: "c1", operation: "orders.create", body: {} } } },
    ],
  };
  const kinds = (value: unknown, pointer = "/do/5/tell") => dataKinds(flow, pointer, value);
  assert.deepEqual(kinds({ note: "Plain words", count: 3 }), [], "what the author typed is the flow's own");
  assert.deepEqual(kinds({ from: "${ $workflow.input[0].data.from }" }), ["mail"], "the event that started the run");
  assert.deepEqual(kinds({ name: "${ $context.read.name }", cells: ["${ $context.rows.values[0] }"] }), ["drive", "office"]);
  assert.deepEqual(kinds({ answer: "${ $context.earlier.body }" }), ["outside"], "what another connection answered");
  assert.deepEqual(kinds({ name: "${ $context.picked.name }" }), ["drive"], "through a step that only arranges values");
  assert.deepEqual(kinds({ all: "${ $context }" }), ["workspace"], "the whole of what earlier steps gave cannot be told apart");
  assert.deepEqual(kinds({ gone: "${ $context.nobody.value }" }), ["workspace"]);
  assert.deepEqual(kinds({ broken: "${ $context.read. }" }), ["workspace"], "an expression that cannot be read is not waved through");
  assert.deepEqual(kinds({ when: "${ $workflow.startedAt.epoch.ms }", by: "${ $runtime.name }" }), []);
  assert.deepEqual(kinds({ subject: "Re: {{event.data.subject}}" }), ["mail"], "W7's placeholders read the event");
  // Inside a loop, the item is of the list the loop goes through, and the index is a number of the flow's own.
  assert.deepEqual(dataKinds(flow, "/do/4/each/do/0/send", { row: "${ $row }", position: "${ $n }" }), ["office"]);
  assert.deepEqual(dataKinds(flow, "/do/5/tell", { row: "${ $row }" }), ["workspace"], "outside its loop, the variable is nothing known");
});

test("a flow a person starts sends what they typed as input", () => {
  const flow: FlowDocument = { document: head, do: [{ send: { call: "automation.connection.call:1@default", with: {} } }] };
  assert.deepEqual(dataKinds(flow, "/do/0/send", { item: "${ $workflow.input.item }" }), ["input"]);
});

test("a connection takes the kinds it names, or every kind with *", () => {
  assert.deepEqual(notAllowed(["drive", "mail"], ["mail"]), ["drive"]);
  assert.deepEqual(notAllowed(["drive", "mail"], ["*"]), []);
  assert.deepEqual(notAllowed([], []), []);
  assert.deepEqual(notAllowed(["input"], []), ["input"], "a connection that names none receives only the flow's own text");
});
