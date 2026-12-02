import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, type FlowDocument } from "@open-workspace/automation-contracts";
import {
  addPath, checkIfTask, exportAs, insertTask, isAvailable, listFilterOf, listFilterTask, loopTask, moveTask, readFlow, removePath, removeTask, schemaOfValue, slotOf, taskAt, variablesAt, walk, withListFilter,
  type FunctionShape,
} from "@open-workspace/automation-contracts/tree";

/* The flowchart's reading of a definition and its edits by insertion (contracts/tree.ts; FLW-011, FLW-012). */

const empty = (): FlowDocument => ({ document: { dsl: flowDslVersion, namespace: "default", name: "invoices", version: "1.0.0" }, schedule: { on: { one: { with: { type: "mail.message.received" } } } }, do: [] });
const call = (name: string, fn: string, input: Record<string, unknown> = {}) => ({ call: fn, with: input, export: exportAs(name) });
const functions: Record<string, FunctionShape> = {
  "flows.extract:1@default": { name: "flows.extract:1@default", title: "Extract", input: {}, output: { type: "object", properties: { amount: { type: "number" }, items: { type: "array", items: { type: "object", properties: { sku: { type: "string" } } } } } } },
  "flows.row.add:1@default": { name: "flows.row.add:1@default", title: "Add row", input: {}, output: { type: "object", properties: { row: { type: "integer" } } } },
};
const shape = (name: string) => functions[name];
const chips = (document: FlowDocument, pointer: string) => variablesAt(document, slotOf(pointer), shape).map((variable) => variable.label);

test("a visual filter exposes the source item schema to later loops and preserves manual edits", () => {
  const flow = empty();
  const itemSchema = { type: "object", properties: { owner: { type: "string" } } };
  const filter = { list: "${ $workflow.input[0].data.tasks }", when: "${ .owner == \"Bob\" }" };
  const { name, task } = listFilterTask(flow);
  const configured = withListFilter(task, filter);
  flow.do = [{ [name]: configured }, { loop: loopTask(flow, "${ $context.filter.items }").task }];
  assert.deepEqual(listFilterOf(configured), filter);
  const vars = variablesAt(flow, { sequence: "/do/1/loop/do", index: 0 }, () => undefined, { properties: { tasks: { type: "array", items: itemSchema } } });
  assert.deepEqual(schemaOfValue("${ $item.owner }", vars), itemSchema.properties.owner);
  assert.equal(listFilterOf({ ...configured, set: { items: "${ [] }" } }), undefined, "a changed expression reopens as the authored set");
});

test("a Check if is a block of a switch and one sequence per path, drawn side by side and joining below", () => {
  let flow = empty();
  flow = insertTask(flow, "/do", 0, "extract", call("extract", "flows.extract:1@default")).document;
  const block = checkIfTask(flow, { yes: "Over 1,000", no: "Otherwise" }, "${ $context.extract.amount > 1000 }");
  flow = insertTask(flow, "/do", 1, block.name, block.task).document;
  const [first, branch] = readFlow(flow);
  assert.equal(first.kind, "call");
  assert.equal(branch.kind, "branch");
  if (branch.kind !== "branch") return;
  assert.deepEqual(branch.paths.map((path) => [path.label, path.when ?? "otherwise", path.sequence]), [
    ["Over 1,000", "${ $context.extract.amount > 1000 }", "/do/1/checkIf/do/1/checkIfYes/do"],
    ["Otherwise", "otherwise", "/do/1/checkIf/do/2/checkIfNo/do"],
  ]);
  // A step at the + inside the first path: the path holds it, the chart still reads as a Check if.
  const added = insertTask(flow, branch.paths[0].sequence, 0, "notify", call("notify", "flows.row.add:1@default"));
  flow = added.document;
  assert.equal(added.pointer, "/do/1/checkIf/do/1/checkIfYes/do/0/notify");
  const again = readFlow(flow)[1];
  assert.ok(again.kind === "branch" && again.paths[0].steps[0].name === "notify");
  // A third path goes before the one taken otherwise, and removing it leaves two again.
  flow = addPath(flow, branch.pointer, "Exactly 1,000", "${ $context.extract.amount == 1000 }");
  const three = readFlow(flow)[1];
  assert.ok(three.kind === "branch");
  if (three.kind !== "branch") return;
  assert.deepEqual(three.paths.map((path) => path.label), ["Over 1,000", "Exactly 1,000", "Otherwise"]);
  flow = removePath(flow, branch.pointer, three.paths[2].name);
  const two = readFlow(flow)[1];
  assert.ok(two.kind === "branch", "a block whose last path went keeps the one before it as the path taken otherwise");
  if (two.kind !== "branch") return;
  assert.deepEqual(two.paths.map((path) => [path.label, path.when === undefined]), [["Over 1,000", false], ["Exactly 1,000", true]]);
});

test("moving a step to another + point redraws the chart; nothing is left unconnected", () => {
  let flow = empty();
  flow = insertTask(flow, "/do", 0, "extract", call("extract", "flows.extract:1@default")).document;
  flow = insertTask(flow, "/do", 1, "addRow", call("addRow", "flows.row.add:1@default", { amount: "${ $context.extract.amount }" })).document;
  const loop = loopTask(flow, "${ $context.extract.items }");
  flow = insertTask(flow, "/do", 2, loop.name, loop.task).document;
  // Dragging Add row into the loop: it moves, and is gone from where it was.
  const moved = moveTask(flow, "/do/1/addRow", "/do/2/forEach/do", 0);
  flow = moved.document;
  assert.equal(moved.pointer, "/do/1/forEach/do/0/addRow");
  assert.deepEqual([...walk(readFlow(flow))].map((node) => node.name), ["extract", "forEach", "addRow"]);
  // Inside the loop, the loop's item may be read, with its fields from the list's schema.
  assert.ok(chips(flow, moved.pointer).includes("forEach › item › sku"));
  // A step cannot go inside itself.
  assert.equal(moveTask(flow, "/do/1/forEach", "/do/1/forEach/do", 0).document, flow);
  assert.deepEqual(readFlow(removeTask(flow, "/do/1/forEach")).map((node) => node.name), ["extract"]);
  assert.equal(taskAt(flow, "/do/7/nothing"), undefined);
});

test("what a step inside a path or a loop gives stays inside: after it, its variables are not available", () => {
  let flow = empty();
  const block = checkIfTask(flow, { yes: "Yes", no: "No" });
  flow = insertTask(flow, "/do", 0, block.name, block.task).document;
  flow = insertTask(flow, "/do/0/checkIf/do/1/checkIfYes/do", 0, "extract", call("extract", "flows.extract:1@default")).document;
  flow = insertTask(flow, "/do", 1, "addRow", call("addRow", "flows.row.add:1@default")).document;
  assert.ok(chips(flow, "/do/0/checkIf/do/1/checkIfYes/do/1/later").includes("Extract › amount"), "after it on its own path");
  assert.ok(!chips(flow, "/do/1/addRow").includes("Extract › amount"), "after the paths join again");
  const after = variablesAt(flow, slotOf("/do/1/addRow"), shape);
  assert.equal(isAvailable({ variable: "context", path: ["extract", "amount"] }, after), false);
  assert.equal(isAvailable({ variable: "workflow", path: ["input", 0, "data", "subject"] }, after), true);
  assert.ok(isAvailable({ variable: "workflow", path: ["input", 0, "actorid"] }, after));
  assert.equal(schemaOfValue("${ $context.extract | tostring }", after), undefined);
  assert.ok(chips(flow, "/do/1/addRow").includes("Starter › subject"));
});
