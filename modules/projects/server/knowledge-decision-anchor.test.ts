import assert from "node:assert/strict";
import { test } from "node:test";
import { createDecisionPassageSource } from "./knowledge-decision-anchor.ts";
import { memoryProjectRecordsRepository } from "./repository.ts";

test("decision discovery pages past 500 without loading decision bodies (BP89)", async () => {
  const repository = memoryProjectRecordsRepository();
  const ids = Array.from({ length: 503 }, (_, i) => "d" + String(i).padStart(4, "0"));
  for (const id of [...ids].reverse().concat("elsewhere")) {
    await repository.putDecision({
      id, workspaceId: id === "elsewhere" ? "other" : "default", question: "Publish?", typeId: null,
      state: "decided", sourcePath: "manual", source: { path: "manual" }, ownerId: "ada",
      deciderIds: ["ada"], consultedIds: [], informedIds: [], deadlineAt: null, chosenOptionId: null,
      chosenOptionVersion: null, decidedBy: "ada", decidedByKind: "person", decidedAt: "2031-01-01T00:00:00Z",
      rationale: null, rationaleDraftedByAi: false, conditions: [], scope: "this_case_only", reversibility: "reversible",
      departmentId: null, projectId: null, sensitivityLabelId: null, expectedOutcome: null, time: {},
      contextCompleteness: { score: 1, workspaceItemsCount: 0, outsideReferencesCount: 0, bySourcePath: {},
        knownGaps: [], partialOutsideWorkspace: false },
      reopenCount: 0, recommendations: [], agentDecision: null, policiesApplied: [], exceptions: [], assumptions: [],
      dependsOnIds: [], outcomeSteps: [], fields: null, version: 1, createdBy: "ada", createdAt: 1, updatedAt: 1,
    });
  }
  const limits: number[] = [];
  const source = createDecisionPassageSource({ repository: {
    ...repository,
    async listDecisions() { assert.fail("Discovery must use the ID cursor"); },
    async listDecisionIdsForIndex(workspace, after, limit) {
      limits.push(limit);
      return repository.listDecisionIdsForIndex(workspace, after, limit);
    },
  } });
  const first = await source.existing("default", undefined, 1);
  const page = await source.existing("default", first.nextCursor, 500);
  const last = await source.existing("default", page.nextCursor, 2);
  assert.deepEqual(limits, [2, 501, 3]);
  assert.equal(first.nextCursor, ids[0]);
  assert.equal(page.nextCursor, ids[500]);
  assert.equal(last.nextCursor, undefined);
  assert.deepEqual([...first.resources, ...page.resources, ...last.resources].map(ref => ref.id), ids);
});
