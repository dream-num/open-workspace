import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectPlan } from "@open-workspace/core/projects";
import { preparePlan, projectPlanFor } from "./project-plan.ts";
import type { StoredGoalBinding } from "./project-repository.ts";

function task(id: string): StoredGoalBinding {
  return {
    id, workspaceId: "alpha", projectId: "release", resourceType: "todos.item",
    resourceId: id, bindingRole: "supporting", title: null, pinnedRevision: null,
    pinnedNativeRevision: null, addedBy: "owner", addedAt: 0,
  };
}

test("a manager edits visible links without overwriting or disclosing hidden predecessors", () => {
  const visible = [task("a"), task("c")];
  const saved: ProjectPlan = {
    baselines: [{ taskId: "b", start: "2028-02-23", end: "2028-02-28" }],
    milestones: [{ id: "1", title: "Launch", done: false, date: "2028-02-29", taskIds: ["a", "b"] }],
    dependencies: [{ before: "a", after: "b" }, { before: "b", after: "c" }],
  };
  const view = projectPlanFor(saved, visible);
  assert.deepEqual(view.dependencies, []);
  assert.deepEqual(view.milestones[0].taskIds, ["a"]);
  const update = preparePlan({ ...view, objective: "Launch" }, visible, saved);
  assert.deepEqual(update.milestones, saved.milestones);
  assert.deepEqual(view.baselines, []);
  assert.deepEqual(update.baselines, saved.baselines);
  const invalid = (start: string, end: string) => preparePlan({ ...view, baselines: [{ taskId: "a", start, end }] }, visible);
  assert.throws(() => invalid("2027-02-29", "2027-03-01"));
  assert.throws(() => invalid("2027-03-02", "2027-03-01"));
  assert.deepEqual(update.dependencies, saved.dependencies);
  assert.throws(() => preparePlan({ ...view, dependencies: [{ before: "c", after: "a" }] }, visible, saved));
  assert.throws(() => preparePlan({ ...view, milestones: [] }, visible, saved));
  assert.throws(() => preparePlan({ ...view, milestones: [{ ...view.milestones[0], date: "2027-02-29" }] }, visible));
});

test("a deep task chain and a cycle through its tail are checked without stack recursion", () => {
  const rows = Array.from({ length: 10000 }, (_, index) => task(String(index)));
  const dependencies = rows.slice(1).map((row, i) => ({ before: rows[i].resourceId, after: row.resourceId }));
  assert.equal(preparePlan({ milestones: [], dependencies }, rows).dependencies.length, 9999);
  dependencies.push({ before: "9999", after: "0" });
  assert.throws(() => preparePlan({ milestones: [], dependencies }, rows), /cannot depend on itself/);
});

test("discussion links and featured dates require both authorized resources and survive an unrelated edit", () => {
  const event = { ...task("review"), resourceType: "calendar.event" };
  const room = { ...task("call"), resourceType: "meet.meeting" };
  const rows = [task("work"), event, room];
  const plan: ProjectPlan = { milestones: [], dependencies: [], featuredEvents: ["review"],
    discussions: [{ taskId: "work", type: "calendar.event", id: "review" }, { taskId: "work", type: "meet.meeting", id: "call" }] };
  const saved = preparePlan(plan, rows);
  const partial = projectPlanFor(saved, [task("work")]);
  assert.deepEqual(partial.discussions, []);
  assert.deepEqual(partial.featuredEvents, []);
  assert.deepEqual(projectPlanFor(saved, [event, room]).discussions, []);
  assert.deepEqual(preparePlan(partial, [task("work")], saved), saved);
  assert.throws(() => preparePlan(plan, [task("work"), event]));
  assert.throws(() => preparePlan({ ...plan, featuredEvents: ["call"] }, rows));
});
