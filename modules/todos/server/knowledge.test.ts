import assert from "node:assert/strict";
import { test } from "node:test";
import { OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO, toWebAnnotationTarget } from "@open-workspace/core/anchors";
import { isPassageAnchor } from "@open-workspace/core/knowledge";
import { buildTaskAnchor } from "./knowledge.ts";

test("buildTaskAnchor emits a valid task anchor mapped to a W3C SpecificResource (E.8, E.10)", () => {
  const anchor = buildTaskAnchor({ id: "task-9", list: "primary:ada" });
  assert.deepEqual(anchor, {
    kind: "task",
    listId: "primary:ada",
    taskId: "task-9",
  });
  assert.equal(isPassageAnchor(anchor), true);

  const webTarget = toWebAnnotationTarget("urn:open-workspace:todos.item:task-9", anchor!, "2");
  assert.equal(typeof webTarget, "object");
  if (typeof webTarget !== "string") {
    assert.equal(webTarget.type, "SpecificResource");
    assert.equal(webTarget.revision, "2");
    assert.deepEqual(webTarget.selector, {
      type: "FragmentSelector",
      value: "task=primary%3Aada/task-9",
      conformsTo: OPEN_WORKSPACE_FRAGMENT_CONFORMS_TO,
    });
  }
});
