import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DecisionEvidencePort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import { memoryOutcomeLadder } from "./outcome-ladder-repository.ts";
import { createOutcomeLadderService } from "./outcome-ladder-service.ts";
import { memoryProjectRecordsRepository } from "./repository.ts";

test("outcomeLadder propagates WorkspaceError thrown by DECISION_EVIDENCE_PORT without swallowing", async () => {
  const projectRecordsRepository = memoryProjectRecordsRepository();
  const ladderRepository = memoryOutcomeLadder();
  const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
  const nowIso = new Date(nowMs).toISOString();

  await projectRecordsRepository.putDecision({
    id: "dec-err-1",
    workspaceId: "default",
    question: "Approve enterprise discount?",
    typeId: "customer-discount",
    state: "decided",
    sourcePath: "manual",
    source: { path: "manual" },
    ownerId: "u-ada",
    deciderIds: ["u-ada"],
    consultedIds: [],
    informedIds: [],
    deadlineAt: null,
    chosenOptionId: null,
    chosenOptionVersion: null,
    decidedBy: "u-ada",
    decidedByKind: "person",
    decidedAt: nowIso,
    rationale: null,
    rationaleDraftedByAi: false,
    conditions: [],
    scope: "this_case_only",
    reversibility: "reversible",
    departmentId: null,
    projectId: null,
    sensitivityLabelId: null,
    expectedOutcome: null,
    time: {},
    contextCompleteness: {
      score: 1,
      workspaceItemsCount: 0,
      outsideReferencesCount: 0,
      bySourcePath: {},
      knownGaps: [],
      partialOutsideWorkspace: false,
    },
    reopenCount: 0,
    recommendations: [],
    agentDecision: null,
    policiesApplied: [],
    exceptions: [],
    assumptions: [],
    dependsOnIds: [],
    outcomeSteps: [],
    fields: null,
    version: 1,
    createdBy: "u-ada",
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const failingEvidencePort: DecisionEvidencePort = {
    async addEvidence() {
      throw new Error("unused");
    },
    async confirmEvidence() {
      throw new Error("unused");
    },
    async withdrawEvidence() {
      throw new Error("unused");
    },
    async listEvidence() {
      return [];
    },
    async setStance() {
      throw new Error("unused");
    },
    async withdrawStance() {},
    async recordOutcomeEvidence() {
      throw new WorkspaceError("forbidden", "Evidence port denied outcome recording.");
    },
  };

  const events = {
    async publish() {
      throw new Error("should not publish when evidencePort throws");
    },
  } as unknown as Events;

  const service = createOutcomeLadderService({
    projectRecordsRepository,
    ladderRepository,
    events,
    evidencePort: () => failingEvidencePort,
    now: () => nowMs,
  });

  const ctx: ExecutionContext = {
    workspace: "default",
    actor: { kind: "person", id: "u-ada", name: "Ada" },
    role: "owner",
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-err-1",
  };

  await assert.rejects(
    () =>
      service.recordStep(ctx, {
        decisionId: "dec-err-1",
        stepKey: "approved",
        gradedOutcome: "accepted",
      }),
    (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    "WorkspaceError from DECISION_EVIDENCE_PORT must propagate instead of being swallowed",
  );

  const steps = await ladderRepository.listOutcomeSteps("default", "dec-err-1", { includeSuperseded: true });
  assert.equal(steps.length, 0, "Failed evidence recording must not persist an orphan outcome step");
});
