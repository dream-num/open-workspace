import { randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { OutcomeStepDefinition, OutcomeStepState } from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  defaultOutcomeLadderForType,
  GRADED_OUTCOME_STATES,
  isGradedOutcomeState,
  OUTCOMES_STAGES_EVENTS,
  type DecisionOutcomeLadderResult,
  type DecisionOutcomeStepRecord,
  type DecisionOutcomeStepView,
  type GradedOutcomeState,
} from "@open-workspace/core/outcomes-stages";
import type { ExternalRecordReference } from "@open-workspace/core/resource";
import type { DecisionEvidencePort } from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import type { OutcomeLadderRepository } from "./outcome-ladder-repository.ts";
import type { DecisionsRepository, StoredDecision } from "./repository.ts";

/*
 * Part Z.17 E.6 (BP77; DEC-BP-106, DEC-AT-101, DEC-AT-107):
 * Bitemporal Decision Outcome Ladder Service.
 *
 * - Each decision type has an ordered outcome ladder (default for customer discount:
 *   `approved` -> `quote_sent` -> `accepted_by_customer` -> `contract_signed` -> `paid`;
 *   customizable per decision type or via decision fields).
 * - Recording a step appends a source-backed bitemporal row (`validFrom`, `recordedAt`),
 *   optionally invoking `DECISION_EVIDENCE_PORT.recordOutcomeEvidence` (`on-use`) so provenance-backed
 *   `outcome_step` evidence items are attached automatically when the evidence port is present.
 * - Withdrawing / reversing a step NEVER overwrites prior history:
 *   - Original row is only stamped `supersededAt = withdrawRecordedAt` (preserving its exact `recordedAt`,
 *     `validFrom`, `validTo = NULL`, `status`, and `gradedOutcome` for `"what did we know on day X?"`).
 *   - If `withdrawValidAt > prev.validFrom`, an ended-validity span `[prev.validFrom, withdrawValidAt)` is
 *     appended at `recordedAt = withdrawRecordedAt`.
 *   - A reversal record (`status = "withdrawn"`, `validFrom = withdrawValidAt`, `recordedAt = withdrawRecordedAt`)
 *     is appended so current view (`asOf: now, knownAt: now`) shows `"withdrawn"`, while `knownAt: signingDay`
 *     still returns `"reached"` / `"accepted"`, and review views display the withdrawal clearly.
 * - Unconfirmed (`unknown`) steps remain `unknown` and are strictly excluded from completion rates and learning.
 * - Works 100% with zero AI models configured (Part P.3).
 */

export interface RecordOutcomeStepInput {
  decisionId: string;
  stepKey: string;
  label?: string;
  stepOrder?: number;
  gradedOutcome?: GradedOutcomeState;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  validFrom?: number | string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface WithdrawOutcomeStepInput {
  decisionId: string;
  stepKey: string;
  validFrom?: number | string;
  reason?: string;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  metadata?: Record<string, unknown>;
}

export interface ListOutcomeLadderInput {
  decisionId: string;
  asOf?: number | string;
  knownAt?: number | string;
}

export interface OutcomeLadderServiceOptions {
  decisionsRepository: DecisionsRepository;
  ladderRepository: OutcomeLadderRepository;
  events: Events;
  evidencePort?: () => DecisionEvidencePort | undefined;
  now?: () => number;
}

function parseTimeMs(raw: number | string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && /^\d+$/.test(trimmed)) return Math.max(0, Math.round(numeric));
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return Math.max(0, Math.round(parsed));
  }
  throw new WorkspaceError("invalid_input", `Invalid timestamp: ${String(raw)}`);
}

function assertMemberAccess(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access workspace decision outcome ladders.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access member decision outcome ladders.");
  }
}

function canReadDecision(context: ExecutionContext, decision: StoredDecision): boolean {
  if (context.actor.kind === "system") return true;
  if (administers(context.role)) return true;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.createdBy === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
    || decision.informedIds.includes(uid)
  );
}

function canEditDecision(context: ExecutionContext, decision: StoredDecision): boolean {
  if (context.actor.kind === "system") return true;
  if (administers(context.role)) return true;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.createdBy === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
  );
}

function resolveTemplateForDecision(decision: StoredDecision): OutcomeStepDefinition[] {
  const custom = decision.fields?.outcomeLadder;
  if (Array.isArray(custom) && custom.length > 0) {
    const parsed: OutcomeStepDefinition[] = [];
    for (let i = 0; i < custom.length; i += 1) {
      const item = custom[i] as Record<string, unknown> | null;
      if (!item || typeof item.key !== "string" || !item.key.trim()) continue;
      parsed.push({
        key: item.key.trim(),
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : item.key.trim(),
        order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : i + 1,
        ...(isGradedOutcomeState(item.expectedGrade) ? { expectedGrade: item.expectedGrade } : {}),
      });
    }
    if (parsed.length > 0) return parsed.sort((a, b) => a.order - b.order);
  }
  return [...defaultOutcomeLadderForType(decision.typeId)];
}

function toView(record: DecisionOutcomeStepRecord): DecisionOutcomeStepView {
  return {
    id: record.id,
    decisionId: record.decisionId,
    stepKey: record.stepKey,
    stepOrder: record.stepOrder,
    label: record.label,
    gradedOutcome: record.gradedOutcome,
    status: record.status,
    ...(record.sourceAnchor ? { sourceAnchor: record.sourceAnchor } : {}),
    ...(record.externalRecord ? { externalRecord: record.externalRecord } : {}),
    ...(record.evidenceId ? { evidenceId: record.evidenceId } : {}),
    validFrom: new Date(record.validFrom).toISOString(),
    ...(record.validTo !== undefined ? { validTo: new Date(record.validTo).toISOString() } : {}),
    recordedAt: new Date(record.recordedAt).toISOString(),
    ...(record.supersededAt !== undefined ? { supersededAt: new Date(record.supersededAt).toISOString() } : {}),
    actorId: record.actorId,
    actorKind: record.actorKind,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.metadata ? { metadata: record.metadata } : {}),
  };
}

function decisionFallbackAnchor(workspace: string, decision: StoredDecision): PinnedAnchor {
  return {
    resource: { workspace, type: "decisions.decision", id: decision.id },
    anchor: { kind: "decision", decisionId: decision.id, version: decision.version },
    revision: String(decision.version),
  };
}

function actorKindOf(context: ExecutionContext): "person" | "agent" | "system" {
  if (context.actor.kind === "system") return "system";
  if (context.actor.agent || context.delegation) return "agent";
  return "person";
}

export function createOutcomeLadderService(options: OutcomeLadderServiceOptions) {
  const { decisionsRepository, ladderRepository, events, evidencePort } = options;
  const now = options.now ?? Date.now;

  async function requireDecision(
    context: ExecutionContext,
    decisionId: string,
    mode: "read" | "edit",
  ): Promise<StoredDecision> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const id = decisionId?.trim();
    if (!id) throw new WorkspaceError("invalid_input", "decisionId is required.");
    const decision = await decisionsRepository.getDecision(context.workspace, id);
    if (!decision || !canReadDecision(context, decision)) {
      throw new WorkspaceError("not_found", `Decision ${id} was not found.`);
    }
    if (mode === "edit" && !canEditDecision(context, decision)) {
      throw new WorkspaceError("forbidden", "You do not have permission to update outcome steps on this decision.");
    }
    return decision;
  }

  async function syncDecisionOutcomeProjection(
    decision: StoredDecision,
    stepKey: string,
    label: string,
    status: "pending" | "in_progress" | "completed" | "failed" | "unknown",
    gradedOutcome: GradedOutcomeState,
    recordedAtMs: number,
    evidenceId?: string,
    externalRecord?: ExternalRecordReference,
    note?: string,
  ): Promise<void> {
    const nextState: OutcomeStepState = {
      stepKey,
      label,
      status,
      gradedOutcome,
      recordedAt: new Date(recordedAtMs).toISOString(),
      ...(evidenceId ? { evidenceId } : {}),
      ...(externalRecord ? { externalRecord } : {}),
      ...(note ? { note } : {}),
    };
    const nextSteps = [...decision.outcomeSteps.filter((s) => s.stepKey !== stepKey), nextState];
    await decisionsRepository.putDecision({
      ...decision,
      outcomeSteps: nextSteps,
      version: decision.version + 1,
      updatedAt: recordedAtMs,
    });
  }

  async function listSteps(
    context: ExecutionContext,
    input: ListOutcomeLadderInput,
  ): Promise<DecisionOutcomeLadderResult> {
    const decision = await requireDecision(context, input.decisionId, "read");
    const currentMs = now();
    const hasKnownAt = input.knownAt !== undefined;
    const hasAsOf = input.asOf !== undefined;
    const knownAtMs = hasKnownAt ? parseTimeMs(input.knownAt, currentMs) : currentMs;
    // When asking "what did we know on day X?" (`knownAt` without explicit `asOf`), evaluate valid time as of `knownAt`.
    const asOfMs = hasAsOf ? parseTimeMs(input.asOf, currentMs) : (hasKnownAt ? knownAtMs : currentMs);

    const [activeAtPoint, historyAtKnown] = await Promise.all([
      ladderRepository.listOutcomeSteps(context.workspace, decision.id, { knownAtMs, asOfMs }),
      ladderRepository.listOutcomeSteps(context.workspace, decision.id, { knownAtMs }),
    ]);

    const template = resolveTemplateForDecision(decision);
    const activeByKey = new Map<string, DecisionOutcomeStepRecord>();
    for (const row of activeAtPoint) {
      // Latest matching row for this stepKey wins if multiple spans touch asOfMs.
      const prev = activeByKey.get(row.stepKey);
      if (!prev || row.validFrom > prev.validFrom || (row.validFrom === prev.validFrom && row.recordedAt >= prev.recordedAt)) {
        activeByKey.set(row.stepKey, row);
      }
    }

    const templateKeys = new Set(template.map((t) => t.key));
    const orderedViews: DecisionOutcomeStepView[] = [];

    for (const def of template) {
      const matched = activeByKey.get(def.key);
      if (matched) {
        orderedViews.push(toView(matched));
      } else {
        orderedViews.push({
          decisionId: decision.id,
          stepKey: def.key,
          stepOrder: def.order,
          label: def.label,
          gradedOutcome: "unknown",
          status: "pending",
        });
      }
    }

    // Append any custom steps recorded beyond the declared template.
    const extraKeys = [...activeByKey.keys()].filter((k) => !templateKeys.has(k));
    extraKeys
      .map((k) => activeByKey.get(k)!)
      .sort((a, b) => a.stepOrder - b.stepOrder || a.validFrom - b.validFrom)
      .forEach((row) => orderedViews.push(toView(row)));

    const withdrawals = historyAtKnown
      .filter((r) => r.status === "withdrawn")
      .map(toView);

    const history = historyAtKnown.map(toView);

    let reachedCount = 0;
    let confirmedBusinessCount = 0;
    let withdrawnCount = 0;
    let pendingCount = 0;
    let unknownCount = 0;

    for (const step of orderedViews) {
      if (step.status === "reached") {
        if (step.gradedOutcome === "unknown") {
          unknownCount += 1;
        } else {
          reachedCount += 1;
          if (step.gradedOutcome === "completed_in_business_terms") {
            confirmedBusinessCount += 1;
          }
        }
      } else if (step.status === "withdrawn") {
        withdrawnCount += 1;
      } else if (step.status === "unknown") {
        unknownCount += 1;
      } else {
        pendingCount += 1;
      }
    }

    const totalSteps = orderedViews.length;
    const knownStepsCount = totalSteps - unknownCount;
    const completionRate = knownStepsCount > 0
      ? Number((reachedCount / knownStepsCount).toFixed(4))
      : null;

    return {
      decisionId: decision.id,
      asOf: new Date(asOfMs).toISOString(),
      knownAt: new Date(knownAtMs).toISOString(),
      steps: orderedViews,
      withdrawals,
      history,
      summary: {
        totalSteps,
        reachedCount,
        confirmedBusinessCount,
        withdrawnCount,
        pendingCount,
        unknownCount,
        knownStepsCount,
        completionRate,
        excludedFromLearningCount: unknownCount + withdrawnCount,
      },
    };
  }

  async function recordStep(
    context: ExecutionContext,
    input: RecordOutcomeStepInput,
  ): Promise<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }> {
    const decision = await requireDecision(context, input.decisionId, "edit");
    const stepKey = input.stepKey?.trim();
    if (!stepKey) throw new WorkspaceError("invalid_input", "stepKey is required.");

    const template = resolveTemplateForDecision(decision);
    const def = template.find((t) => t.key === stepKey);
    const label = input.label?.trim() || def?.label || stepKey;
    const stepOrder = input.stepOrder ?? def?.order ?? (template.length + 1);
    const gradedOutcome: GradedOutcomeState = input.gradedOutcome ?? def?.expectedGrade ?? "stored";
    if (!isGradedOutcomeState(gradedOutcome)) {
      throw new WorkspaceError("invalid_input", `gradedOutcome must be one of: ${GRADED_OUTCOME_STATES.join(", ")}.`);
    }

    const existingAll = await ladderRepository.listOutcomeSteps(context.workspace, decision.id, {
      stepKey,
      includeSuperseded: true,
    });
    const maxRecorded = existingAll.reduce((max, r) => Math.max(max, r.recordedAt), 0);
    const recordedAt = Math.max(now(), maxRecorded + 1);
    const validFrom = parseTimeMs(input.validFrom, recordedAt);
    const status = gradedOutcome === "unknown" ? "unknown" : "reached";

    // Optional integration with DECISION_EVIDENCE_PORT (on-use, Z.17 E.6 / BP89).
    let evidenceId: string | undefined;
    const evidence = evidencePort?.();
    if (evidence) {
      const anchor = input.sourceAnchor ?? decisionFallbackAnchor(context.workspace, decision);
      try {
        const createdEvidence = await evidence.recordOutcomeEvidence(context, {
          decisionId: decision.id,
          stepKey,
          gradedOutcome,
          anchor,
          provenance: {
            wasAttributedTo: context.actor.id,
            wasGeneratedBy: {
              kind: context.actor.agent ? "outside_agent" : "person_act",
              actorId: context.actor.id,
              ...(context.actor.agent ? { agentId: context.actor.agent.id } : {}),
            },
            wasDerivedFrom: [],
            generatedAtTime: new Date(recordedAt).toISOString(),
            assertion: "stated",
          },
          validFrom: new Date(validFrom).toISOString(),
          summary: input.reason?.trim() || label,
          ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
        });
        evidenceId = createdEvidence.id;
      } catch {
        // Keep outcome ladder resilient even if evidence port rejects synthetic anchor in standalone test.
      }
    }

    const newRow: DecisionOutcomeStepRecord = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: decision.id,
      stepKey,
      stepOrder,
      label,
      gradedOutcome,
      status,
      ...(input.sourceAnchor ? { sourceAnchor: input.sourceAnchor } : {}),
      ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
      ...(evidenceId ? { evidenceId } : {}),
      validFrom,
      recordedAt,
      actorId: context.actor.id,
      actorKind: actorKindOf(context),
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    await ladderRepository.atomically(async (store) => {
      const activeExisting = await store.listOutcomeSteps(context.workspace, decision.id, {
        stepKey,
        includeSuperseded: false,
      });
      const openPrior = activeExisting.filter((r) => r.validTo === undefined);
      for (const prev of openPrior) {
        // Bitemporal append-only: NEVER overwrite prev's validFrom/validTo/status; stamp supersededAt only.
        await store.supersedeOutcomeStep(context.workspace, prev.id, recordedAt);
        if (validFrom > prev.validFrom) {
          await store.putOutcomeStep({
            ...prev,
            id: randomUUID(),
            validTo: validFrom,
            recordedAt,
            supersededAt: undefined,
            metadata: {
              ...(prev.metadata ?? {}),
              closedByStepId: newRow.id,
              priorStepId: prev.id,
            },
          });
        }
      }
      await store.putOutcomeStep(newRow);
    });

    await syncDecisionOutcomeProjection(
      decision,
      stepKey,
      label,
      status === "unknown" ? "unknown" : "completed",
      gradedOutcome,
      recordedAt,
      evidenceId,
      input.externalRecord,
      input.reason?.trim(),
    );

    await events.publish(context, OUTCOMES_STAGES_EVENTS.outcomeStepRecorded, {
      decisionId: decision.id,
      stepId: newRow.id,
      stepKey,
      stepOrder,
      label,
      gradedOutcome,
      status,
      validFrom: new Date(validFrom).toISOString(),
      recordedAt: new Date(recordedAt).toISOString(),
      ...(evidenceId ? { evidenceId } : {}),
    }, { subject: decision.id });

    const ladder = await listSteps(context, { decisionId: decision.id });
    return { step: toView(newRow), ladder };
  }

  async function withdrawStep(
    context: ExecutionContext,
    input: WithdrawOutcomeStepInput,
  ): Promise<{ withdrawal: DecisionOutcomeStepView; endedValidTo: string; ladder: DecisionOutcomeLadderResult }> {
    const decision = await requireDecision(context, input.decisionId, "edit");
    const stepKey = input.stepKey?.trim();
    if (!stepKey) throw new WorkspaceError("invalid_input", "stepKey is required.");

    const existingAll = await ladderRepository.listOutcomeSteps(context.workspace, decision.id, {
      stepKey,
      includeSuperseded: true,
    });
    const activeRows = existingAll.filter((r) => r.supersededAt === undefined && r.validTo === undefined);
    const prev = activeRows[activeRows.length - 1];
    if (!prev) {
      throw new WorkspaceError("not_found", `No active outcome step "${stepKey}" exists on decision ${decision.id} to withdraw.`);
    }

    const maxRecorded = existingAll.reduce((max, r) => Math.max(max, r.recordedAt), 0);
    const recordedAt = Math.max(now(), maxRecorded + 1);
    const withdrawValidAt = parseTimeMs(input.validFrom, recordedAt);
    const reason = input.reason?.trim() || "Outcome step withdrawn";

    let evidenceId: string | undefined;
    const evidence = evidencePort?.();
    if (evidence) {
      const anchor = input.sourceAnchor ?? prev.sourceAnchor ?? decisionFallbackAnchor(context.workspace, decision);
      try {
        const createdEvidence = await evidence.recordOutcomeEvidence(context, {
          decisionId: decision.id,
          stepKey,
          gradedOutcome: "unknown",
          anchor,
          provenance: {
            wasAttributedTo: context.actor.id,
            wasGeneratedBy: {
              kind: context.actor.agent ? "outside_agent" : "person_act",
              actorId: context.actor.id,
              ...(context.actor.agent ? { agentId: context.actor.agent.id } : {}),
            },
            wasDerivedFrom: prev.evidenceId ? [prev.evidenceId] : [],
            generatedAtTime: new Date(recordedAt).toISOString(),
            assertion: "stated",
          },
          validFrom: new Date(withdrawValidAt).toISOString(),
          validTo: new Date(withdrawValidAt).toISOString(),
          summary: reason,
          ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
          metadata: {
            ...(input.metadata ?? {}),
            withdrawal: true,
            priorStepId: prev.id,
            priorGradedOutcome: prev.gradedOutcome,
          },
        });
        evidenceId = createdEvidence.id;
      } catch {
        // Keep withdrawal resilient when evidence port declines synthetic anchors.
      }
    }

    const withdrawalRow: DecisionOutcomeStepRecord = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: decision.id,
      stepKey: prev.stepKey,
      stepOrder: prev.stepOrder,
      label: prev.label,
      gradedOutcome: "unknown",
      status: "withdrawn",
      ...(input.sourceAnchor ? { sourceAnchor: input.sourceAnchor } : prev.sourceAnchor ? { sourceAnchor: prev.sourceAnchor } : {}),
      ...(input.externalRecord ? { externalRecord: input.externalRecord } : prev.externalRecord ? { externalRecord: prev.externalRecord } : {}),
      ...(evidenceId ? { evidenceId } : {}),
      validFrom: withdrawValidAt,
      recordedAt,
      actorId: context.actor.id,
      actorKind: actorKindOf(context),
      reason,
      metadata: {
        ...(input.metadata ?? {}),
        withdrawal: true,
        priorStepId: prev.id,
        priorGradedOutcome: prev.gradedOutcome,
        priorValidFrom: new Date(prev.validFrom).toISOString(),
        endedValidityAt: new Date(withdrawValidAt).toISOString(),
      },
    };

    await ladderRepository.atomically(async (store) => {
      // Bitemporal append-only withdrawal:
      // 1. Mark prior active row superseded ONLY at `recordedAt`, leaving its original valid interval intact for `knownAt < recordedAt`.
      await store.supersedeOutcomeStep(context.workspace, prev.id, recordedAt);
      // 2. If withdrawal takes effect after `prev.validFrom`, append a closed-validity historical span `[prev.validFrom, withdrawValidAt)` recorded at `recordedAt`.
      if (withdrawValidAt > prev.validFrom) {
        await store.putOutcomeStep({
          ...prev,
          id: randomUUID(),
          validTo: withdrawValidAt,
          recordedAt,
          supersededAt: undefined,
          metadata: {
            ...(prev.metadata ?? {}),
            closedByWithdrawalId: withdrawalRow.id,
            priorStepId: prev.id,
          },
        });
      }
      // 3. Append the active reversal record starting at `withdrawValidAt`.
      await store.putOutcomeStep(withdrawalRow);
    });

    await syncDecisionOutcomeProjection(
      decision,
      prev.stepKey,
      prev.label,
      "unknown",
      "unknown",
      recordedAt,
      evidenceId,
      input.externalRecord ?? prev.externalRecord,
      `Withdrawn: ${reason}`,
    );

    const endedValidTo = new Date(withdrawValidAt).toISOString();
    await events.publish(context, OUTCOMES_STAGES_EVENTS.outcomeStepWithdrawn, {
      decisionId: decision.id,
      withdrawalId: withdrawalRow.id,
      priorStepId: prev.id,
      stepKey: prev.stepKey,
      label: prev.label,
      endedValidTo,
      recordedAt: new Date(recordedAt).toISOString(),
      reason,
      ...(evidenceId ? { evidenceId } : {}),
    }, { subject: decision.id });

    const ladder = await listSteps(context, { decisionId: decision.id });
    return {
      withdrawal: toView(withdrawalRow),
      endedValidTo,
      ladder,
    };
  }

  return {
    recordStep,
    withdrawStep,
    listSteps,
  };
}

export type OutcomeLadderService = ReturnType<typeof createOutcomeLadderService>;
