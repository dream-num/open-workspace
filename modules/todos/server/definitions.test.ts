import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { todoOperations } from "./definitions.ts";

test("every To-dos capability declares its grantable act and resource", () => {
  const definitions: CapabilityDefinition[] = Object.values(todoOperations);
  for (const { id, acts } of definitions) {
    assert.ok(acts, id);
    assert.ok(isGrantAct(acts.act), id);
    assert.ok(isGrantResourceKind(acts.resource), id);
  }
  assert.deepEqual(todoOperations.assignItem.acts, { act: "assign", resource: "todos.todo", reaches: ["people"] });
  assert.equal(todoOperations.createItem.acts.undo, todoOperations.deleteItem.id);
});
