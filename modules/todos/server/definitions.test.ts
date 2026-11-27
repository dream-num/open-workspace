import assert from "node:assert/strict";
import { test } from "node:test";
import { actConditionProblems, type CapabilityDefinition } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { todoOperations } from "./definitions.ts";

test("every To-dos capability declares its grantable acts and resources", () => {
  const definitions: CapabilityDefinition[] = Object.values(todoOperations);
  for (const { id, input, acts } of definitions) {
    assert.ok(acts?.length, id);
    assert.deepEqual(actConditionProblems(acts, input), [], id);
    for (const { act, resource, undo } of acts) {
      assert.ok(isGrantAct(act), id);
      assert.ok(isGrantResourceKind(resource), id);
      if (undo) assert.equal(definitions.find(entry => entry.id === undo)?.kind, "command", id);
    }
  }
  assert.deepEqual(todoOperations.assignItem.acts, [{ act: "assign", resource: "todos.todo", target: "item", reaches: ["people"] }]);
  assert.equal(todoOperations.createItem.acts[0].undo, todoOperations.deleteItem.id);
});
