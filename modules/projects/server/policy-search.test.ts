import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryProjectPoliciesRepository, POLICY_RESOURCE } from "./policy-repository.ts";
import { createPoliciesService } from "./policy-service.ts";
import { memoryProjectRecordsRepository } from "./repository.ts";

test("Policy search checks the effective interval at read time without changing historical citations", async () => {
  const policiesRepository = memoryProjectPoliciesRepository();
  let now = 9;
  const noDecision = async () => assert.fail("A policy search must not open a decision.");
  const source = createPoliciesService({
    policiesRepository, projectRecordsRepository: memoryProjectRecordsRepository(), now: () => now,
    events: createEvents({ outbox: memoryOutbox(), tasks: createTasks({ repository: memoryTasks() }) }),
    requireReadableDecision: noDecision, requireEditableDecision: noDecision,
  }).createPolicyPassageSource();
  const context: ExecutionContext = {
    workspace: "studio", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read"], role: "member", channel: "http", requestId: "policy",
  };
  const resource = { workspace: context.workspace, type: POLICY_RESOURCE, id: "travel" };
  await policiesRepository.putPolicy({
    workspaceId: resource.workspace, id: resource.id, slug: "travel", title: "Travel", category: "Expenses", versionNumber: 2,
    summary: "Travel receipts", rulesText: "Keep receipts.", policyLimits: {}, effectiveFrom: 10, effectiveUntil: 20,
    status: "approved_locked", driveFileId: null, pinnedFileVersion: null, supersedesPolicyId: null,
    ownerUserId: "bob", departmentIds: [], decisionTypeIds: [], approvedBy: "bob", approvedAt: 1,
    approvalRequestId: null, createdAt: 1, updatedAt: 1,
  });
  const revisions = () => source.readableRevisions(context, [resource], "candidate", "Policy");
  assert.deepEqual(await revisions(), [undefined]);
  now = 10;
  assert.deepEqual(await revisions(), ["2"]);
  assert.deepEqual(await source.readableRevisions({ ...context, role: "guest" }, [resource], "candidate", "Policy"), [undefined]);
  now = 20;
  assert.deepEqual(await revisions(), [undefined]);
  assert.deepEqual(await source.readableRevisions(context, [resource]), ["2"]);
});
