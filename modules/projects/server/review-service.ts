import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_EVENTS,
  type ContextGap,
  type DecisionSourcePath,
} from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { fingerprintOf } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { DecisionEvidenceRepository, StoredDecisionEvidence } from "./evidence-repository.ts";
import type {
  DecisionReviewStatus,
  DecisionReviewVerdict,
  ProjectGovernanceRepository,
  PinnedMaterialVersion,
  ReviewMaterialChange,
  ReviewOutcomeSnapshot,
  StoredDecisionRetentionHold,
  StoredDecisionReview,
} from "./governance-repository.ts";
import type { ProjectRecordsRepository, StoredDecision, StoredDecisionAction, StoredDecisionMaterial } from "./repository.ts";
import { ADMIN_PROJECT_GOVERNANCE_PRIVILEGE, type DecisionTypesService } from "./types-service.ts";

/*
 * BP76 — Post-Decision Reviews (Z.7), Context Completeness (Z.8), and BP21 Retention & Legal Holds (Z.9)
 * (DEC-BP-041, DEC-BP-042, DEC-BP-044, DEC-BP-AT-06, DEC-BP-AT-08).
 *
 * Works 100% deterministically with zero AI model configured (Part P.3).
 */

export const DECISION_REVIEW_RESOURCE = "projects.review";
export const DECISION_HOLD_RESOURCE = "projects.hold";
export const REVIEW_ATTENTION_KIND = "projects.review.due";
export const PARTIAL_CONTEXT_WARNING = "Part of the discussion happened outside the workspace";
export const LITIGATION_DISCOVERY_NOTICE =
  "Decisions, recorded rationale, evidence items, and pinned versions of cited materials are subject to legal holds and litigation discovery. Active legal holds preserve all covered decisions and pinned material versions past retention expiry until explicitly released.";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DecisionReviewView {
  id: string;
  workspaceId: string;
  decisionId: string;
  dueAt: string;
  broughtForwardReason?: string;
  status: DecisionReviewStatus;
  verdict?: DecisionReviewVerdict;
  expectedSummary?: string;
  actualSummary?: string;
  outcomeSnapshot?: ReviewOutcomeSnapshot;
  materialChanges: ReviewMaterialChange[];
  lessonsLearned?: string;
  attentionItemId?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContextCompletenessReport {
  decisionId: string;
  status: "complete" | "partial";
  score: number;
  warning?: string;
  observed: {
    workspaceMaterialsCount: number;
    workspaceMaterials: Array<{
      id: string;
      kind: string;
      title: string;
      knownAt?: string;
      sourcePath?: DecisionSourcePath;
      stale: boolean;
    }>;
    externalReferencesCount: number;
    externalReferences: Array<{
      id: string;
      title: string;
      system?: string;
      recordId?: string;
      url?: string;
    }>;
    evidenceItemsCount: number;
    actionsCount: number;
    byAccumulationPath: {
      structured: number;
      manual: number;
      outside_agent: number;
      model: number;
    };
  };
  knownGaps: ContextGap[];
  partialOutsideWorkspace: boolean;
}

export interface DecisionRetentionHoldView {
  id: string;
  workspaceId: string;
  decisionId?: string;
  projectId?: string;
  holdId?: string;
  retentionRuleId?: string;
  pinnedMaterialVersions: PinnedMaterialVersion[];
  reason: string;
  placedBy: string;
  placedAt: string;
  releasedAt?: string;
  releasedBy?: string;
  active: boolean;
}

export interface DecisionRetentionCheckResult {
  decisionId: string;
  allowed: boolean;
  blockedBy: "hold" | "rule" | null;
  holdIds: string[];
  ruleId?: string;
  protectedScopes: Array<"decision" | "rationale" | "evidence" | "pinned_materials">;
  pinnedMaterialVersions: PinnedMaterialVersion[];
  reason: string;
  litigationDiscoveryNotice: string;
}

export interface DecisionReviewGovernanceServiceOptions {
  projectRecordsRepository: ProjectRecordsRepository;
  governanceRepository: ProjectGovernanceRepository;
  evidenceRepository?: DecisionEvidenceRepository;
  typesService: DecisionTypesService;
  events: Events;
  authorization?: Authorization;
  notifications?: Notifications;
  canReadMaterial?: () =>
    | ((
        context: ExecutionContext,
        material: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
      ) => Promise<boolean>)
    | undefined;
  retention?: () => RetentionPort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  now?: () => number;
}

function parseTimestampMs(raw: number | string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed));
  }
  throw new WorkspaceError("invalid_input", `Invalid timestamp: ${String(raw)}`);
}

function assertMember(context: ExecutionContext): void {
  if (context.actor.kind === "system") return;
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access decision reviews or context completeness.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access member decision workflows.");
  }
}

/** Strict participant-only live visibility (Z.1, KNO-003). */
function canReadDecision(context: ExecutionContext, decision: StoredDecision): boolean {
  if (decision.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  const uid = context.actor.id;
  return (
    decision.ownerId === uid
    || decision.deciderIds.includes(uid)
    || decision.consultedIds.includes(uid)
    || decision.informedIds.includes(uid)
  );
}

function materializeReview(stored: StoredDecisionReview): DecisionReviewView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    dueAt: new Date(stored.dueAt).toISOString(),
    ...(stored.broughtForwardReason ? { broughtForwardReason: stored.broughtForwardReason } : {}),
    status: stored.status,
    ...(stored.verdict ? { verdict: stored.verdict } : {}),
    ...(stored.expectedSummary ? { expectedSummary: stored.expectedSummary } : {}),
    ...(stored.actualSummary ? { actualSummary: stored.actualSummary } : {}),
    ...(stored.outcomeSnapshot ? { outcomeSnapshot: stored.outcomeSnapshot } : {}),
    materialChanges: stored.materialChanges,
    ...(stored.lessonsLearned ? { lessonsLearned: stored.lessonsLearned } : {}),
    ...(stored.attentionItemId ? { attentionItemId: stored.attentionItemId } : {}),
    ...(stored.reviewedBy ? { reviewedBy: stored.reviewedBy } : {}),
    ...(stored.reviewedAt !== null ? { reviewedAt: new Date(stored.reviewedAt).toISOString() } : {}),
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
  };
}

function materializeHold(stored: StoredDecisionRetentionHold): DecisionRetentionHoldView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    ...(stored.decisionId ? { decisionId: stored.decisionId } : {}),
    ...(stored.projectId ? { projectId: stored.projectId } : {}),
    ...(stored.holdId ? { holdId: stored.holdId } : {}),
    ...(stored.retentionRuleId ? { retentionRuleId: stored.retentionRuleId } : {}),
    pinnedMaterialVersions: stored.pinnedMaterialVersions,
    reason: stored.reason,
    placedBy: stored.placedBy,
    placedAt: new Date(stored.placedAt).toISOString(),
    ...(stored.releasedAt !== null ? { releasedAt: new Date(stored.releasedAt).toISOString() } : {}),
    ...(stored.releasedBy ? { releasedBy: stored.releasedBy } : {}),
    active: stored.releasedAt === null,
  };
}

function compileExpectedVsActual(
  decision: StoredDecision,
  actions: readonly StoredDecisionAction[],
  materials: readonly StoredDecisionMaterial[],
  atMs: number,
): {
  expectedSummary: string;
  actualSummary: string;
  outcomeSnapshot: ReviewOutcomeSnapshot;
  materialChanges: ReviewMaterialChange[];
} {
  const completedSteps: ReviewOutcomeSnapshot["completedSteps"] = [];
  const failedSteps: ReviewOutcomeSnapshot["failedSteps"] = [];
  const pendingSteps: ReviewOutcomeSnapshot["pendingSteps"] = [];
  const unknownSteps: ReviewOutcomeSnapshot["unknownSteps"] = [];

  for (const step of decision.outcomeSteps) {
    if (step.gradedOutcome === "unknown" || step.status === "unknown") {
      unknownSteps.push({ stepKey: step.stepKey, ...(step.label ? { label: step.label } : {}), gradedOutcome: "unknown" });
    } else if (step.gradedOutcome === "completed_in_business_terms" || step.status === "completed") {
      completedSteps.push({
        stepKey: step.stepKey,
        ...(step.label ? { label: step.label } : {}),
        gradedOutcome: step.gradedOutcome,
        ...(step.recordedAt ? { recordedAt: step.recordedAt } : {}),
      });
    } else if (step.status === "failed") {
      failedSteps.push({
        stepKey: step.stepKey,
        ...(step.label ? { label: step.label } : {}),
        gradedOutcome: step.gradedOutcome,
        ...(step.recordedAt ? { recordedAt: step.recordedAt } : {}),
      });
    } else {
      pendingSteps.push({
        stepKey: step.stepKey,
        ...(step.label ? { label: step.label } : {}),
        gradedOutcome: step.gradedOutcome,
      });
    }
  }

  let businessCompleted = 0;
  let inProgress = 0;
  let failed = 0;
  let unknownActions = 0;
  for (const action of actions) {
    if (action.gradedOutcome === "unknown") {
      unknownActions += 1;
    } else if (action.gradedOutcome === "completed_in_business_terms") {
      businessCompleted += 1;
    } else if (action.status === "failed" || action.status === "cancelled") {
      failed += 1;
    } else {
      inProgress += 1;
    }
  }

  const materialChanges: ReviewMaterialChange[] = materials
    .filter((m) => m.stale || Boolean(m.driftSummary))
    .map((m) => ({
      materialId: m.id,
      title: m.title,
      ...(m.knownAt ? { knownAt: m.knownAt } : {}),
      stale: Boolean(m.stale),
      ...(m.driftSummary ? { driftSummary: m.driftSummary } : {}),
    }));

  const expectedParts: string[] = [];
  if (decision.expectedOutcome?.trim()) {
    expectedParts.push(decision.expectedOutcome.trim());
  } else {
    expectedParts.push(`Expected outcome for "${decision.question}"`);
  }
  if (decision.conditions.length > 0) {
    expectedParts.push(`Conditions: ${decision.conditions.join("; ")}`);
  }
  const expectedSummary = expectedParts.join(" | ");

  const actualParts: string[] = [];
  if (completedSteps.length > 0) {
    actualParts.push(`Completed business steps: ${completedSteps.map((s) => s.label || s.stepKey).join(", ")}`);
  }
  if (failedSteps.length > 0) {
    actualParts.push(`Failed steps: ${failedSteps.map((s) => s.label || s.stepKey).join(", ")}`);
  }
  if (businessCompleted > 0) {
    actualParts.push(`${businessCompleted} action(s) completed in business terms`);
  }
  if (inProgress > 0) {
    actualParts.push(`${inProgress} action(s) in progress`);
  }
  if (failed > 0) {
    actualParts.push(`${failed} action(s) failed`);
  }
  if (unknownSteps.length > 0 || unknownActions > 0) {
    actualParts.push(
      `Unknown (unconfirmed, isolated): ${unknownSteps.length} step(s), ${unknownActions} action(s)`,
    );
  }
  if (materialChanges.length > 0) {
    actualParts.push(`${materialChanges.length} cited material(s) changed since knownAt`);
  }
  const actualSummary = actualParts.length > 0
    ? actualParts.join("; ")
    : "No confirmed business outcomes recorded yet (unknown outcomes isolated).";

  const outcomeSnapshot: ReviewOutcomeSnapshot = {
    completedSteps,
    failedSteps,
    pendingSteps,
    unknownSteps,
    actionsSummary: {
      total: actions.length,
      businessCompleted,
      inProgress,
      failed,
      unknown: unknownActions,
    },
    ...(decision.fields?.processMeasures && typeof decision.fields.processMeasures === "object"
      ? { processMeasuresSummary: decision.fields.processMeasures as Record<string, unknown> }
      : {}),
    ...(decision.fields?.feedbackSummary && typeof decision.fields.feedbackSummary === "object"
      ? { feedbackSummary: decision.fields.feedbackSummary as Record<string, unknown> }
      : {}),
    compiledAt: new Date(atMs).toISOString(),
  };

  return { expectedSummary, actualSummary, outcomeSnapshot, materialChanges };
}

function collectPinnedMaterials(
  decisions: readonly StoredDecision[],
  materialsByDecision: ReadonlyMap<string, readonly StoredDecisionMaterial[]>,
  evidenceByDecision?: ReadonlyMap<string, readonly StoredDecisionEvidence[]>,
): PinnedMaterialVersion[] {
  const out: PinnedMaterialVersion[] = [];
  const seen = new Set<string>();
  for (const decision of decisions) {
    const mats = materialsByDecision.get(decision.id) ?? [];
    for (const m of mats) {
      const resourceType = m.sourceResourceType ?? m.pinned?.resource.type;
      const resourceId = m.sourceResourceId ?? m.pinned?.resource.id;
      const revision = m.pinned?.revision;
      const dedupeKey = `${decision.id}:${m.id}:${resourceId ?? ""}:${revision ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        decisionId: decision.id,
        materialId: m.id,
        kind: m.kind,
        title: m.title,
        ...(resourceType ? { resourceType } : {}),
        ...(resourceId ? { resourceId } : {}),
        ...(revision ? { revision } : {}),
        ...(m.knownAt ? { knownAt: m.knownAt } : {}),
        ...(m.pinned ? { anchor: m.pinned } : {}),
      });
    }
    // Also include Drive/Office/workspace files cited in decision_evidence anchors (Finding 7)!
    const evs = evidenceByDecision?.get(decision.id) ?? [];
    for (const ev of evs) {
      const res = ev.anchor?.resource;
      if (!res?.type || !res?.id) continue;
      if (res.type === "projects.decision") continue;
      const normType = res.type === "file" ? "drive.file" : res.type;
      const revision = ev.anchor.revision;
      const dedupeKey = `${decision.id}:ev:${ev.id}:${res.id}:${revision ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        decisionId: decision.id,
        materialId: `evidence:${ev.id}`,
        kind: ev.kind,
        title: ev.summary?.slice(0, 120) || `Cited evidence (${normType})`,
        resourceType: normType,
        resourceId: res.id,
        ...(revision ? { revision } : {}),
        anchor: ev.anchor,
      });
    }
  }
  return out;
}

const POST_DECISION_REVIEWABLE_STATES = new Set(["decided", "carrying_out", "done", "reviewed"]);

export interface DecisionReviewGovernanceService {
  scheduleAfterDecided(workspaceId: string, decision: StoredDecision, decidedAtMs: number): Promise<DecisionReviewView | undefined>;
  cancelOpenReviewsOnReopen(workspaceId: string, decisionId: string): Promise<number>;
  scheduleReview(
    context: ExecutionContext,
    input: { decisionId: string; dueAt?: string | number; reviewPeriodDays?: number; broughtForwardReason?: string },
  ): Promise<DecisionReviewView>;
  triggerDueReviews(
    context: ExecutionContext,
    input?: { asOf?: string | number; decisionId?: string; broughtForwardReason?: string },
  ): Promise<{ triggered: DecisionReviewView[]; skippedCount: number }>;
  getReview(context: ExecutionContext, reviewId: string): Promise<DecisionReviewView>;
  listReviews(
    context: ExecutionContext,
    filter?: { decisionId?: string; status?: DecisionReviewStatus; limit?: number },
  ): Promise<DecisionReviewView[]>;
  completeReview(
    context: ExecutionContext,
    input: { reviewId?: string; decisionId?: string; verdict: DecisionReviewVerdict; lessonsLearned: string },
  ): Promise<DecisionReviewView>;
  getContextCompleteness(context: ExecutionContext, decisionId: string): Promise<ContextCompletenessReport>;
  placeHold(
    context: ExecutionContext,
    input: { decisionId?: string; projectId?: string; retentionRuleId?: string; reason: string; name?: string },
  ): Promise<DecisionRetentionHoldView>;
  releaseHold(
    context: ExecutionContext,
    input: { holdRecordId: string; releaseReason?: string },
  ): Promise<DecisionRetentionHoldView>;
  listHolds(
    context: ExecutionContext,
    filter?: { decisionId?: string; projectId?: string; activeOnly?: boolean },
  ): Promise<DecisionRetentionHoldView[]>;
  checkRetention(
    context: ExecutionContext,
    input: { decisionId: string; materialResourceId?: string; materialRevision?: string; asOf?: string | number },
  ): Promise<DecisionRetentionCheckResult>;
  isDecisionUnderActiveHold(context: ExecutionContext, decision: StoredDecision): Promise<boolean>;
  assertDecisionNotUnderLegalHold(context: ExecutionContext, decision: StoredDecision, action: string): Promise<void>;
  syncResourceIntoActiveHolds(
    context: ExecutionContext,
    decision: StoredDecision,
    extraPins?: readonly PinnedMaterialVersion[],
  ): Promise<void>;
}

export function createDecisionReviewGovernanceService(
  options: DecisionReviewGovernanceServiceOptions,
): DecisionReviewGovernanceService {
  const { projectRecordsRepository, governanceRepository, evidenceRepository, typesService, events, authorization, notifications } = options;
  const now = options.now ?? Date.now;

  async function requireGovernanceAdmin(context: ExecutionContext, action: string): Promise<void> {
    if (context.actor.kind === "system") return;
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", `Delegated callers without administer permission cannot ${action}.`);
    }
    if (context.role === "guest" || (context.actor.kind === "service" && !context.scopes.includes("admin"))) {
      throw new WorkspaceError("forbidden", `Only workspace administrators can ${action}.`);
    }
    if (isUnrestrictedOrgAdmin(context)) return;
    const privs = options.adminPrivileges?.();
    if (privs) {
      if (await privs.isUnrestrictedAdmin(context)) return;
      const scope = await privs.scopeForPrivileges(context, [ADMIN_PROJECT_GOVERNANCE_PRIVILEGE, "admin.retention.manage"]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError(
      "forbidden",
      `Organization-wide administrator privilege "${ADMIN_PROJECT_GOVERNANCE_PRIVILEGE}" or "admin.retention.manage" is required to ${action}.`,
    );
  }

  /** Fail-closed live source-rights check shared with `ProjectRecordsService.canReadStoredMaterial`. */
  async function checkMaterialReadable(
    context: ExecutionContext,
    material: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
  ): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    const shared = options.canReadMaterial?.();
    if (shared) {
      return shared(context, material);
    }
    // Fail-closed fallback checking BOTH pinned.resource and sourceResourceType/sourceResourceId.
    const checks: Array<{ type: string; id: string; workspace?: string }> = [];
    if (material.pinned?.resource?.type && material.pinned.resource.id) {
      checks.push({
        type: material.pinned.resource.type,
        id: material.pinned.resource.id,
        workspace: material.pinned.resource.workspace,
      });
    }
    if (material.sourceResourceType || material.sourceResourceId) {
      if (!material.sourceResourceType || !material.sourceResourceId) return false;
      checks.push({
        type: material.sourceResourceType,
        id: material.sourceResourceId,
        workspace: material.pinned?.resource.workspace ?? context.workspace,
      });
    }
    for (const ref of checks) {
      if (ref.workspace && ref.workspace !== context.workspace) return false;
      const normType = ref.type === "file" ? "drive.file" : ref.type;
      if (normType === "projects.decision") {
        const target = await projectRecordsRepository.getDecision(context.workspace, ref.id);
        if (!target || !canReadDecision(context, target)) return false;
      } else if (normType === "drive.file" || normType === "drive.folder" || normType === "drive.drive") {
        if (!authorization) return false;
        const ok = await authorization
          .check(context, { workspace: context.workspace, type: normType, id: ref.id }, "read")
          .then(() => true)
          .catch(() => false);
        if (!ok) return false;
      } else {
        return false;
      }
    }
    return true;
  }

  async function maskReviewForCaller(
    context: ExecutionContext,
    stored: StoredDecisionReview,
  ): Promise<DecisionReviewView> {
    const view = materializeReview(stored);
    if (context.actor.kind === "system" || view.materialChanges.length === 0) return view;
    const materials = await projectRecordsRepository.listMaterials(context.workspace, stored.decisionId);
    const byId = new Map(materials.map((m) => [m.id, m]));
    const maskedChanges: ReviewMaterialChange[] = [];
    for (const change of view.materialChanges) {
      const mat = byId.get(change.materialId);
      const readable = mat
        ? (mat.kind === "outside_record" ? true : await checkMaterialReadable(context, mat))
        : false;
      if (readable) {
        maskedChanges.push(change);
      } else {
        maskedChanges.push({
          materialId: change.materialId,
          title: "Restricted material",
          ...(change.knownAt ? { knownAt: change.knownAt } : {}),
          stale: change.stale,
        });
      }
    }
    return { ...view, materialChanges: maskedChanges };
  }

  async function requireReadableDecision(context: ExecutionContext, decisionId: string): Promise<StoredDecision> {
    assertMember(context);
    const decision = await projectRecordsRepository.getDecision(context.workspace, decisionId);
    if (!decision || !canReadDecision(context, decision)) {
      throw new WorkspaceError("not_found", `Decision "${decisionId}" not found.`);
    }
    return decision;
  }

  async function scheduleAfterDecided(
    workspaceId: string,
    decision: StoredDecision,
    decidedAtMs: number,
  ): Promise<DecisionReviewView | undefined> {
    if (decision.fields?.reviewDisabled === true) return undefined;

    let dueAtMs: number | undefined;
    if (decision.time.reviewAt) {
      const parsed = Date.parse(decision.time.reviewAt);
      if (Number.isFinite(parsed)) dueAtMs = Math.trunc(parsed);
    }
    if (dueAtMs === undefined && decision.typeId) {
      const dtype = await typesService.findTypeByIdOrSlug(workspaceId, decision.typeId);
      if (dtype && dtype.reviewPeriodDays !== null && dtype.reviewPeriodDays > 0) {
        dueAtMs = decidedAtMs + dtype.reviewPeriodDays * DAY_MS;
      }
    }
    if (dueAtMs === undefined) return undefined;

    const existing = await governanceRepository.getLatestReviewForDecision(workspaceId, decision.id);
    if (existing && (existing.status === "scheduled" || existing.status === "due")) {
      const updated: StoredDecisionReview = {
        ...existing,
        dueAt: dueAtMs,
        updatedAt: decidedAtMs,
      };
      await governanceRepository.putReview(updated);
      return materializeReview(updated);
    }

    const created: StoredDecisionReview = {
      id: randomUUID(),
      workspaceId,
      decisionId: decision.id,
      dueAt: dueAtMs,
      broughtForwardReason: null,
      status: "scheduled",
      verdict: null,
      expectedSummary: decision.expectedOutcome ?? null,
      actualSummary: null,
      outcomeSnapshot: null,
      materialChanges: [],
      lessonsLearned: null,
      attentionItemId: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: decidedAtMs,
      updatedAt: decidedAtMs,
    };
    await governanceRepository.putReview(created);
    return materializeReview(created);
  }

  async function cancelOpenReviewsOnReopen(workspaceId: string, decisionId: string): Promise<number> {
    const existing = await governanceRepository.listReviews(workspaceId, { decisionId, limit: 50 });
    const at = now();
    let skipped = 0;
    for (const rev of existing) {
      if (rev.status === "scheduled" || rev.status === "due") {
        await governanceRepository.putReview({
          ...rev,
          status: "skipped",
          updatedAt: at,
        });
        skipped += 1;
      }
    }
    return skipped;
  }

  async function scheduleReview(
    context: ExecutionContext,
    input: { decisionId: string; dueAt?: string | number; reviewPeriodDays?: number; broughtForwardReason?: string },
  ): Promise<DecisionReviewView> {
    const decision = await requireReadableDecision(context, input.decisionId);
    const uid = context.actor.id;
    const canManageReview =
      context.actor.kind === "system"
      || decision.ownerId === uid
      || decision.deciderIds.includes(uid);
    if (!canManageReview) {
      throw new WorkspaceError("forbidden", "Only the decision owner or named deciders can schedule a post-decision review.");
    }
    if (!POST_DECISION_REVIEWABLE_STATES.has(decision.state)) {
      throw new WorkspaceError("conflict", "A post-decision review can only be scheduled once the decision is decided.");
    }

    const at = now();
    const baseTimeMs = decision.decidedAt ? Date.parse(decision.decidedAt) || at : at;
    let dueAtMs: number;
    if (input.dueAt !== undefined) {
      dueAtMs = parseTimestampMs(input.dueAt, at);
    } else if (input.reviewPeriodDays !== undefined) {
      if (!Number.isFinite(input.reviewPeriodDays) || input.reviewPeriodDays < 0) {
        throw new WorkspaceError("invalid_input", "reviewPeriodDays must be a non-negative number.");
      }
      dueAtMs = baseTimeMs + Math.trunc(input.reviewPeriodDays) * DAY_MS;
    } else {
      const dtype = await typesService.findTypeByIdOrSlug(context.workspace, decision.typeId);
      const days = dtype?.reviewPeriodDays && dtype.reviewPeriodDays > 0 ? dtype.reviewPeriodDays : 30;
      dueAtMs = baseTimeMs + days * DAY_MS;
    }

    const saved = await governanceRepository.atomically(async (store) => {
      const existing = await store.getLatestReviewForDecision(context.workspace, decision.id);
      if (existing && existing.status === "due") {
        throw new WorkspaceError("conflict", "A due post-decision review is already awaiting completion for this decision.");
      }
      const review: StoredDecisionReview = existing && existing.status === "scheduled"
        ? {
            ...existing,
            dueAt: dueAtMs,
            broughtForwardReason: input.broughtForwardReason?.trim() || existing.broughtForwardReason,
            updatedAt: at,
          }
        : {
            id: randomUUID(),
            workspaceId: context.workspace,
            decisionId: decision.id,
            dueAt: dueAtMs,
            broughtForwardReason: input.broughtForwardReason?.trim() || null,
            status: "scheduled",
            verdict: null,
            expectedSummary: decision.expectedOutcome ?? null,
            actualSummary: null,
            outcomeSnapshot: null,
            materialChanges: [],
            lessonsLearned: null,
            attentionItemId: null,
            reviewedBy: null,
            reviewedAt: null,
            createdAt: at,
            updatedAt: at,
          };
      await store.putReview(review);
      return review;
    });
    return maskReviewForCaller(context, saved);
  }

  async function triggerDueReviews(
    context: ExecutionContext,
    input: { asOf?: string | number; decisionId?: string; broughtForwardReason?: string } = {},
  ): Promise<{ triggered: DecisionReviewView[]; skippedCount: number }> {
    assertMember(context);
    const at = now();
    const asOfMs = parseTimestampMs(input.asOf, at);
    const isSystem = context.actor.kind === "system";
    const uid = context.actor.id;
    const broughtForwardReason = input.broughtForwardReason?.trim() || undefined;
    const isBringingForward = Boolean(broughtForwardReason) || asOfMs > at;

    const isOwnerOrDecider = (decision: StoredDecision) =>
      isSystem || decision.ownerId === uid || decision.deciderIds.includes(uid);

    let candidates: Array<{ review: StoredDecisionReview | null; decision: StoredDecision }> = [];

    if (input.decisionId) {
      const decision = await requireReadableDecision(context, input.decisionId);
      if (isBringingForward && !isOwnerOrDecider(decision)) {
        throw new WorkspaceError(
          "forbidden",
          "Only the decision owner or named deciders can bring a post-decision review forward.",
        );
      }
      const latest = await governanceRepository.getLatestReviewForDecision(context.workspace, decision.id);
      if (latest && latest.status === "scheduled") {
        if (broughtForwardReason || latest.dueAt <= asOfMs) {
          candidates = [{ review: latest, decision }];
        }
      } else if (!latest && broughtForwardReason && POST_DECISION_REVIEWABLE_STATES.has(decision.state)) {
        candidates = [{ review: null, decision }];
      }
    } else {
      const allScheduled = await governanceRepository.listReviews(context.workspace, {
        status: "scheduled",
        dueBeforeMs: asOfMs,
        limit: 200,
      });
      // Participant-only visibility (NO blanket admin bypass!): non-system callers only trigger decisions
      // they participate in, and bringing reviews forward (`asOf > now` or reason) requires owner/decider!
      for (const rev of allScheduled) {
        const dec = await projectRecordsRepository.getDecision(context.workspace, rev.decisionId);
        if (!dec) continue;
        if (!isSystem && !canReadDecision(context, dec)) continue;
        if (isBringingForward && !isOwnerOrDecider(dec)) continue;
        candidates.push({ review: rev, decision: dec });
      }
    }

    const triggered: DecisionReviewView[] = [];
    let skippedCount = 0;

    for (const candidate of candidates) {
      const { decision } = candidate;
      if (!POST_DECISION_REVIEWABLE_STATES.has(decision.state)) {
        skippedCount += 1;
        continue;
      }

      const [actions, materials] = await Promise.all([
        projectRecordsRepository.listActions(context.workspace, decision.id),
        projectRecordsRepository.listMaterials(context.workspace, decision.id),
      ]);
      const compiled = compileExpectedVsActual(decision, actions, materials, asOfMs);

      // Atomically claim/transition `scheduled` -> `due` (with deterministic attentionItemId) BEFORE
      // sending the P2 attention item or publishing the event so concurrent calls NEVER send duplicates!
      const claimed = await governanceRepository.atomically(async (store): Promise<StoredDecisionReview | null> => {
        if (candidate.review) {
          const fresh = await store.getReview(context.workspace, candidate.review.id);
          if (!fresh || fresh.status !== "scheduled" || fresh.attentionItemId) {
            return null;
          }
          const attentionKey = `projects.review.due:${fresh.id}`;
          const updated: StoredDecisionReview = {
            ...fresh,
            status: "due",
            broughtForwardReason: broughtForwardReason || fresh.broughtForwardReason,
            expectedSummary: compiled.expectedSummary,
            actualSummary: compiled.actualSummary,
            outcomeSnapshot: compiled.outcomeSnapshot,
            materialChanges: compiled.materialChanges,
            attentionItemId: attentionKey,
            updatedAt: at,
          };
          await store.putReview(updated);
          return updated;
        }
        // Bringing forward a decision without a scheduled review yet: enforce at most one active review!
        const latestNow = await store.getLatestReviewForDecision(context.workspace, decision.id);
        if (latestNow && (latestNow.status === "scheduled" || latestNow.status === "due")) {
          if (latestNow.status === "due" || latestNow.attentionItemId) return null;
          const attentionKey = `projects.review.due:${latestNow.id}`;
          const updated: StoredDecisionReview = {
            ...latestNow,
            status: "due",
            broughtForwardReason: broughtForwardReason || latestNow.broughtForwardReason,
            expectedSummary: compiled.expectedSummary,
            actualSummary: compiled.actualSummary,
            outcomeSnapshot: compiled.outcomeSnapshot,
            materialChanges: compiled.materialChanges,
            attentionItemId: attentionKey,
            updatedAt: at,
          };
          await store.putReview(updated);
          return updated;
        }
        const newId = randomUUID();
        const attentionKey = `projects.review.due:${newId}`;
        const created: StoredDecisionReview = {
          id: newId,
          workspaceId: context.workspace,
          decisionId: decision.id,
          dueAt: asOfMs,
          broughtForwardReason: broughtForwardReason ?? null,
          status: "due",
          verdict: null,
          expectedSummary: compiled.expectedSummary,
          actualSummary: compiled.actualSummary,
          outcomeSnapshot: compiled.outcomeSnapshot,
          materialChanges: compiled.materialChanges,
          lessonsLearned: null,
          attentionItemId: attentionKey,
          reviewedBy: null,
          reviewedAt: null,
          createdAt: at,
          updatedAt: at,
        };
        await store.putReview(created);
        return created;
      });

      if (!claimed) {
        skippedCount += 1;
        continue;
      }

      // Deliver AT MOST ONE P2 Part K attention item to the decision owner (DEC-BP-041, DEC-BP-AT-06).
      if (notifications && decision.ownerId && claimed.attentionItemId) {
        const completeInput = { reviewId: claimed.id, verdict: "kept", lessonsLearned: "Reviewed as expected." };
        await notifications.notify(context, {
          recipients: [decision.ownerId],
          includeActor: true,
          app: "projects",
          category: "review",
          key: claimed.attentionItemId,
          title: { id: "projects.notify.reviewDue", params: { question: decision.question } },
          body: {
            id: "projects.notify.reviewDueBody",
            params: {
              expected: compiled.expectedSummary,
              actual: compiled.actualSummary,
            },
          },
          link: `/#/projects/${encodeURIComponent(decision.id)}`,
          resource: { type: "projects.decision", id: decision.id },
          actor: context.actor.id,
          attention: {
            kind: REVIEW_ATTENTION_KIND,
            level: "P2",
            levelReason: claimed.broughtForwardReason
              ? `Post-decision review brought forward: ${claimed.broughtForwardReason}`
              : "Post-decision review is due for expected-vs-actual check.",
            decision: true,
            actions: [
              {
                id: "complete-review",
                label: "Complete review",
                capability: "projects.review.complete",
                input: completeInput,
                fingerprint: fingerprintOf("projects.review.complete", completeInput),
                primary: true,
                style: "primary",
              },
            ],
            secondLevelLinks: [
              { kind: "other", label: "Open decision", href: `/#/projects/${encodeURIComponent(decision.id)}` },
            ],
          },
        }).catch(() => undefined);
      }

      await events.publish(
        context,
        DECISION_EVENTS.reviewDue,
        {
          reviewId: claimed.id,
          decisionId: decision.id,
          ownerId: decision.ownerId,
          dueAt: new Date(claimed.dueAt).toISOString(),
          ...(claimed.broughtForwardReason ? { broughtForwardReason: claimed.broughtForwardReason } : {}),
          expectedSummary: compiled.expectedSummary,
          actualSummary: compiled.actualSummary,
          unknownOutcomeCount: compiled.outcomeSnapshot.unknownSteps.length + compiled.outcomeSnapshot.actionsSummary.unknown,
          attentionLevel: "P2",
        },
        { subject: decision.id },
      );

      triggered.push(await maskReviewForCaller(context, claimed));
    }

    return { triggered, skippedCount };
  }

  async function getReview(context: ExecutionContext, reviewId: string): Promise<DecisionReviewView> {
    assertMember(context);
    const review = await governanceRepository.getReview(context.workspace, reviewId);
    if (!review) throw new WorkspaceError("not_found", `Decision review "${reviewId}" not found.`);
    await requireReadableDecision(context, review.decisionId);
    return maskReviewForCaller(context, review);
  }

  async function listReviews(
    context: ExecutionContext,
    filter: { decisionId?: string; status?: DecisionReviewStatus; limit?: number } = {},
  ): Promise<DecisionReviewView[]> {
    assertMember(context);
    if (filter.decisionId) {
      await requireReadableDecision(context, filter.decisionId);
      const rows = await governanceRepository.listReviews(context.workspace, filter);
      return Promise.all(rows.map((r) => maskReviewForCaller(context, r)));
    }
    const rows = await governanceRepository.listReviews(context.workspace, {
      ...(filter.status ? { status: filter.status } : {}),
      limit: Math.min(200, filter.limit ?? 100),
    });
    const visible: DecisionReviewView[] = [];
    for (const row of rows) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, row.decisionId);
      if (dec && canReadDecision(context, dec)) {
        visible.push(await maskReviewForCaller(context, row));
      }
    }
    return visible;
  }

  async function completeReview(
    context: ExecutionContext,
    input: { reviewId?: string; decisionId?: string; verdict: DecisionReviewVerdict; lessonsLearned: string },
  ): Promise<DecisionReviewView> {
    assertMember(context);
    const lessonsLearned = input.lessonsLearned.trim();
    if (!lessonsLearned) {
      throw new WorkspaceError("invalid_input", "Lessons learned are required to complete a post-decision review.");
    }

    let review: StoredDecisionReview | undefined;
    if (input.reviewId) {
      review = await governanceRepository.getReview(context.workspace, input.reviewId);
    } else if (input.decisionId) {
      review = await governanceRepository.getLatestReviewForDecision(context.workspace, input.decisionId);
    }
    if (!review) {
      throw new WorkspaceError("not_found", "Decision review not found.");
    }

    const decision = await requireReadableDecision(context, review.decisionId);
    const uid = context.actor.id;
    if (context.actor.kind !== "system" && decision.ownerId !== uid && !decision.deciderIds.includes(uid)) {
      throw new WorkspaceError("forbidden", "Only the decision owner or a named decider can complete this review.");
    }
    if (!POST_DECISION_REVIEWABLE_STATES.has(decision.state)) {
      throw new WorkspaceError(
        "conflict",
        `Cannot complete a post-decision review while the decision is in "${decision.state}" state.`,
      );
    }
    if (review.status === "completed") {
      throw new WorkspaceError("conflict", "This post-decision review is already completed.");
    }
    if (review.status === "skipped") {
      throw new WorkspaceError("conflict", "This post-decision review was skipped after the decision was reopened.");
    }

    const at = now();
    const [actions, materials] = await Promise.all([
      projectRecordsRepository.listActions(context.workspace, decision.id),
      projectRecordsRepository.listMaterials(context.workspace, decision.id),
    ]);
    const compiled = review.outcomeSnapshot
      ? {
          expectedSummary: review.expectedSummary ?? decision.expectedOutcome ?? decision.question,
          actualSummary: review.actualSummary ?? "",
          outcomeSnapshot: review.outcomeSnapshot,
          materialChanges: review.materialChanges,
        }
      : compileExpectedVsActual(decision, actions, materials, at);

    const completed = await projectRecordsRepository.atomically(async (store): Promise<StoredDecisionReview> => {
      const freshDecision = await store.getDecision(context.workspace, decision.id);
      if (!freshDecision || !POST_DECISION_REVIEWABLE_STATES.has(freshDecision.state)) {
        throw new WorkspaceError(
          "conflict",
          `Cannot complete a post-decision review while the decision is in "${freshDecision?.state ?? "unknown"}" state.`,
        );
      }
      const freshReview = await governanceRepository.getReview(context.workspace, review.id);
      if (!freshReview || freshReview.status === "completed" || freshReview.status === "skipped") {
        throw new WorkspaceError("conflict", "This post-decision review can no longer be completed.");
      }
      const nextReview: StoredDecisionReview = {
        ...freshReview,
        status: "completed",
        verdict: input.verdict,
        expectedSummary: compiled.expectedSummary,
        actualSummary: compiled.actualSummary,
        outcomeSnapshot: compiled.outcomeSnapshot,
        materialChanges: compiled.materialChanges,
        lessonsLearned,
        reviewedBy: context.actor.id,
        reviewedAt: at,
        updatedAt: at,
      };
      const nextDecision: StoredDecision = {
        ...freshDecision,
        state: "reviewed",
        version: freshDecision.version + 1,
        updatedAt: at,
      };
      await governanceRepository.putReview(nextReview);
      await store.putDecision(nextDecision);
      await events.publish(
        context,
        DECISION_EVENTS.reviewCompleted,
        {
          reviewId: nextReview.id,
          decisionId: freshDecision.id,
          verdict: input.verdict,
          reviewedBy: context.actor.id,
          reviewedAt: new Date(at).toISOString(),
          ...(freshDecision.typeId ? { decisionTypeId: freshDecision.typeId } : {}),
          ...(freshDecision.departmentId ? { departmentId: freshDecision.departmentId } : {}),
        },
        { subject: freshDecision.id },
      );
      return nextReview;
    });

    noteAudit(context, {
      resource: { workspace: context.workspace, type: DECISION_REVIEW_RESOURCE, id: completed.id },
    });

    return maskReviewForCaller(context, completed);
  }

  /**
   * Z.8 Context Completeness (`projects.context.completeness`, DEC-BP-042):
   * Live participant-only check; separates observed items/external refs/accumulation paths from
   * known gaps, and NEVER presents partial context as complete.
   */
  async function getContextCompleteness(
    context: ExecutionContext,
    decisionId: string,
  ): Promise<ContextCompletenessReport> {
    const decision = await requireReadableDecision(context, decisionId);
    const [materials, actions, evidenceList] = await Promise.all([
      projectRecordsRepository.listMaterials(context.workspace, decision.id),
      projectRecordsRepository.listActions(context.workspace, decision.id),
      evidenceRepository
        ? evidenceRepository.listEvidence(context.workspace, decision.id, { includeSuperseded: false, limit: 500 })
        : Promise.resolve([]),
    ]);

    const byAccumulationPath = {
      structured: 0,
      manual: 0,
      outside_agent: 0,
      model: 0,
    };
    const bumpPath = (path: DecisionSourcePath | undefined) => {
      if (!path) return;
      byAccumulationPath[path] = (byAccumulationPath[path] ?? 0) + 1;
    };
    bumpPath(decision.sourcePath);

    const workspaceMaterials: ContextCompletenessReport["observed"]["workspaceMaterials"] = [];
    const externalReferences: ContextCompletenessReport["observed"]["externalReferences"] = [];
    const knownGaps: ContextGap[] = [];
    const existingGapKeys = new Set<string>();
    const addGap = (gap: ContextGap) => {
      const k = `${gap.kind}:${gap.source ?? ""}:${gap.description}`;
      if (existingGapKeys.has(k)) return;
      existingGapKeys.add(k);
      knownGaps.push(gap);
    };

    // Preserve any explicitly recorded outside-workspace gaps on the decision (e.g., outside meetings/chat threads).
    for (const storedGap of decision.contextCompleteness?.knownGaps ?? []) {
      if (
        storedGap.kind === "outside_meeting_no_minutes"
        || storedGap.kind === "outside_chat_thread"
        || storedGap.kind === "outside_system_no_receipts"
      ) {
        addGap(storedGap);
      }
    }
    const fields = decision.fields ?? {};
    if (fields.outsideMeetingWithoutMinutes === true) {
      addGap({
        kind: "outside_meeting_no_minutes",
        description: "Part of the discussion occurred in an outside meeting without workspace minutes.",
      });
    }
    if (fields.unbridgedExternalChat === true) {
      addGap({
        kind: "outside_chat_thread",
        description: "Relevant discussion occurred in an unbridged external chat thread.",
      });
    }

    for (const mat of materials) {
      bumpPath(mat.sourcePath);
      const readable = mat.kind === "outside_record"
        ? true
        : await checkMaterialReadable(context, mat);

      if (!readable) {
        addGap({
          kind: "unreadable_material",
          description: "A cited workspace material is restricted under your live access rights.",
          source: mat.id,
        });
        continue;
      }

      if (mat.kind === "outside_record" || mat.externalRecord) {
        externalReferences.push({
          id: mat.id,
          title: mat.title,
          ...(mat.externalRecord?.systemName ? { system: mat.externalRecord.systemName } : {}),
          ...(mat.externalRecord?.recordId ? { recordId: mat.externalRecord.recordId } : {}),
          ...(mat.externalRecord?.href ? { url: mat.externalRecord.href } : {}),
        });
      } else {
        workspaceMaterials.push({
          id: mat.id,
          kind: mat.kind,
          title: mat.title,
          ...(mat.knownAt ? { knownAt: mat.knownAt } : {}),
          ...(mat.sourcePath ? { sourcePath: mat.sourcePath } : {}),
          stale: Boolean(mat.stale),
        });
      }

      if (mat.stale) {
        addGap({
          kind: "stale_material",
          description: `Material "${mat.title}" changed since ${mat.knownAt ?? "it was pinned"}.`,
          source: mat.id,
        });
      }
    }

    // Count active, non-withdrawn, caller-readable evidence accumulation paths & detect unreadable evidence sources.
    let visibleEvidenceCount = 0;
    for (const ev of evidenceList) {
      if (ev.assertion === "rejected") continue;
      if (ev.metadata?.withdrawn === true || ev.validTo !== null) continue;
      const anchorType = ev.anchor?.resource?.type;
      const anchorReadable = !anchorType || anchorType === "projects.decision" && ev.anchor.resource.id === decision.id
        ? true
        : await checkMaterialReadable(context, { pinned: ev.anchor });
      if (!anchorReadable) {
        addGap({
          kind: "unreadable_material",
          description: "A cited evidence source is restricted under your live access rights.",
          source: ev.id,
        });
        continue;
      }
      visibleEvidenceCount += 1;
      if (ev.provenance.wasGeneratedBy.kind === "extraction_run") bumpPath("model");
      else if (ev.provenance.wasGeneratedBy.kind === "outside_agent") bumpPath("outside_agent");
      else if (ev.kind === "outcome_step") bumpPath("structured");
      else bumpPath("manual");
    }

    for (const action of actions) {
      if ((action.kind === "outside_write" || action.driver === "outside_system") && action.gradedOutcome === "unknown") {
        addGap({
          kind: "outside_system_no_receipts",
          description: `Outside action "${action.title}" has no confirmed receipt yet (outcome: unknown).`,
          source: action.id,
        });
      }
    }

    // Check required materials declared on the decision's DecisionType.
    if (decision.typeId) {
      const dtype = await typesService.findTypeByIdOrSlug(context.workspace, decision.typeId);
      if (dtype?.requiredMaterials.length) {
        const lowerTitles = workspaceMaterials.map((m) => m.title.toLowerCase());
        const lowerExt = externalReferences.map((e) => e.title.toLowerCase());
        const allTitles = [...lowerTitles, ...lowerExt];
        for (const req of dtype.requiredMaterials) {
          const needle = req.toLowerCase();
          const matched = allTitles.some((t) => t.includes(needle) || needle.includes(t));
          if (!matched) {
            addGap({
              kind: "missing_required_material",
              description: `Required material for type "${dtype.name}" is missing: ${req}.`,
              source: dtype.id,
            });
          }
        }
      }
    }

    const partialOutsideWorkspace =
      externalReferences.length > 0
      || knownGaps.some(
        (g) =>
          g.kind === "outside_meeting_no_minutes"
          || g.kind === "outside_chat_thread"
          || g.kind === "outside_system_no_receipts",
      );

    const hasAnyGap = knownGaps.length > 0 || partialOutsideWorkspace;
    const totalSignals = Math.max(1, workspaceMaterials.length + externalReferences.length + visibleEvidenceCount + 1);
    const gapPenalty = Math.min(0.65, knownGaps.length * 0.15);
    const outsidePenalty = externalReferences.length > 0
      ? Math.min(0.25, (externalReferences.length / totalSignals) * 0.3)
      : 0;
    const rawScore = hasAnyGap ? Math.min(0.95, 1 - gapPenalty - outsidePenalty) : 1;
    const score = Math.max(0.1, Number(rawScore.toFixed(2)));
    const status: "complete" | "partial" = hasAnyGap ? "partial" : "complete";

    return {
      decisionId: decision.id,
      status,
      score,
      ...(status === "partial" ? { warning: PARTIAL_CONTEXT_WARNING } : {}),
      observed: {
        workspaceMaterialsCount: workspaceMaterials.length,
        workspaceMaterials,
        externalReferencesCount: externalReferences.length,
        externalReferences,
        evidenceItemsCount: visibleEvidenceCount,
        actionsCount: actions.length,
        byAccumulationPath,
      },
      knownGaps,
      partialOutsideWorkspace,
    };
  }

  // ---------------------------------------------------------------------------
  // BP21 Retention & Legal Holds (Z.9, DEC-BP-044, DEC-BP-AT-08)
  // ---------------------------------------------------------------------------

  async function placeHold(
    context: ExecutionContext,
    input: { decisionId?: string; projectId?: string; retentionRuleId?: string; reason: string; name?: string },
  ): Promise<DecisionRetentionHoldView> {
    await requireGovernanceAdmin(context, "place a legal hold on decisions");
    const decisionId = input.decisionId?.trim() || null;
    const projectId = input.projectId?.trim() || null;
    const reason = input.reason.trim();
    if (!decisionId && !projectId) {
      throw new WorkspaceError("invalid_input", "Either decisionId or projectId is required to place a legal hold.");
    }
    if (!reason) {
      throw new WorkspaceError("invalid_input", "A legal hold requires a documented reason.");
    }

    const coveredDecisions: StoredDecision[] = [];
    if (decisionId) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, decisionId);
      if (!dec) throw new WorkspaceError("not_found", `Decision "${decisionId}" not found.`);
      coveredDecisions.push(dec);
    }
    if (projectId) {
      const projectDecisions = await projectRecordsRepository.listDecisions(context.workspace, { projectId, limit: 500 });
      for (const dec of projectDecisions) {
        if (!coveredDecisions.some((d) => d.id === dec.id)) coveredDecisions.push(dec);
      }
    }

    const materialsByDecision = new Map<string, StoredDecisionMaterial[]>();
    const evidenceByDecision = new Map<string, StoredDecisionEvidence[]>();
    for (const dec of coveredDecisions) {
      materialsByDecision.set(dec.id, await projectRecordsRepository.listMaterials(context.workspace, dec.id));
      if (evidenceRepository) {
        evidenceByDecision.set(
          dec.id,
          await evidenceRepository.listEvidence(context.workspace, dec.id, { includeSuperseded: true, limit: 1000 }),
        );
      }
    }
    const pinnedMaterialVersions = collectPinnedMaterials(coveredDecisions, materialsByDecision, evidenceByDecision);

    const targetResources = new Set<string>();
    if (decisionId) targetResources.add(decisionId);
    if (projectId) targetResources.add(projectId);
    for (const dec of coveredDecisions) targetResources.add(dec.id);
    for (const pin of pinnedMaterialVersions) {
      if (pin.resourceId) targetResources.add(pin.resourceId);
    }

    // Create paired BP21 legal hold so Drive/Office/Mail/Chat/Decisions retention sweeps also honor it.
    let linkedBp21HoldId: string | null = null;
    const retentionPort = options.retention?.();
    if (retentionPort) {
      const holdName = input.name?.trim()
        || (projectId ? `Project ${projectId} decision hold` : `Decision ${decisionId} hold`);
      const bp21Hold = await retentionPort.createHold(context, {
        name: holdName.slice(0, 120),
        app: pinnedMaterialVersions.some((p) => p.resourceId) || Boolean(projectId) ? "all" : "projects",
        targetResources: [...targetResources],
        reason,
      });
      linkedBp21HoldId = bp21Hold.id;
    }

    const at = now();
    const record: StoredDecisionRetentionHold = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId,
      projectId,
      holdId: linkedBp21HoldId,
      retentionRuleId: input.retentionRuleId?.trim() || null,
      pinnedMaterialVersions,
      reason,
      placedBy: context.actor.id,
      placedAt: at,
      releasedAt: null,
      releasedBy: null,
    };

    try {
      await governanceRepository.putRetentionHold(record);
    } catch (error) {
      // Roll back paired BP21 hold on DB failure so no orphan legal hold lingers!
      if (retentionPort && linkedBp21HoldId) {
        await retentionPort
          .releaseHold(context, linkedBp21HoldId, "Rolled back after decision hold persistence failure")
          .catch(() => undefined);
      }
      throw error;
    }
    noteAudit(context, {
      resource: { workspace: context.workspace, type: DECISION_HOLD_RESOURCE, id: record.id },
    });

    return materializeHold(record);
  }

  async function releaseHold(
    context: ExecutionContext,
    input: { holdRecordId: string; releaseReason?: string },
  ): Promise<DecisionRetentionHoldView> {
    await requireGovernanceAdmin(context, "release a decision legal hold");
    const existing = await governanceRepository.getRetentionHold(context.workspace, input.holdRecordId);
    if (!existing) throw new WorkspaceError("not_found", `Decision retention hold "${input.holdRecordId}" not found.`);
    if (existing.releasedAt !== null) return materializeHold(existing);

    const at = now();
    const retentionPort = options.retention?.();
    if (retentionPort) {
      const bp21Ids = new Set<string>();
      if (existing.holdId) bp21Ids.add(existing.holdId);
      for (const pin of existing.pinnedMaterialVersions) {
        if (pin.bp21HoldId) bp21Ids.add(pin.bp21HoldId);
      }
      const releaseMsg = input.releaseReason?.trim() || "Released from decision governance";
      for (const holdId of bp21Ids) {
        const bp21 = await retentionPort.getHold(context, holdId);
        if (bp21 && bp21.state === "active") {
          await retentionPort.releaseHold(context, holdId, releaseMsg);
        }
      }
    }

    const updated: StoredDecisionRetentionHold = {
      ...existing,
      releasedAt: at,
      releasedBy: context.actor.id,
    };
    await governanceRepository.putRetentionHold(updated);
    noteAudit(context, {
      resource: { workspace: context.workspace, type: DECISION_HOLD_RESOURCE, id: updated.id },
    });

    return materializeHold(updated);
  }

  async function listHolds(
    context: ExecutionContext,
    filter: { decisionId?: string; projectId?: string; activeOnly?: boolean } = {},
  ): Promise<DecisionRetentionHoldView[]> {
    await requireGovernanceAdmin(context, "list decision legal holds");
    const rows = await governanceRepository.listRetentionHolds(context.workspace, filter);
    return rows.map(materializeHold);
  }

  async function isDecisionUnderActiveHold(context: ExecutionContext, decision: StoredDecision): Promise<boolean> {
    const localHolds = await governanceRepository.listActiveHoldsForDecisionOrProject(
      context.workspace,
      decision.id,
      decision.projectId,
    );
    if (localHolds.length > 0) return true;
    const retentionPort = options.retention?.();
    if (retentionPort) {
      const check = await retentionPort.canDeleteByPolicy(context, {
        app: "projects",
        resourceId: decision.id,
        ...(decision.projectId ? { containerId: decision.projectId } : {}),
        createdAt: decision.createdAt,
        asOf: now(),
      });
      if (!check.allowed && check.blockedBy === "hold") return true;
    }
    return false;
  }

  async function assertDecisionNotUnderLegalHold(
    context: ExecutionContext,
    decision: StoredDecision,
    action: string,
  ): Promise<void> {
    if (await isDecisionUnderActiveHold(context, decision)) {
      throw new WorkspaceError(
        "conflict",
        `Cannot ${action} while decision "${decision.id}" or its project is protected by an active legal hold.`,
      );
    }
  }

  /**
   * Synchronizes newly created project decisions or newly attached Drive/Office materials & evidence
   * into any active local + BP21 legal holds covering that decision or project!
   */
  async function syncResourceIntoActiveHolds(
    context: ExecutionContext,
    decision: StoredDecision,
    extraPins: readonly PinnedMaterialVersion[] = [],
  ): Promise<void> {
    const activeHolds = await governanceRepository.listActiveHoldsForDecisionOrProject(
      context.workspace,
      decision.id,
      decision.projectId,
    );
    if (activeHolds.length === 0) return;

    const retentionPort = options.retention?.();
    for (const hold of activeHolds) {
      const existingKeys = new Set(
        hold.pinnedMaterialVersions.map((p) => `${p.decisionId}:${p.materialId}:${p.resourceId ?? ""}:${p.revision ?? ""}`),
      );
      const newPins = extraPins.filter((p) => {
        const key = `${p.decisionId}:${p.materialId}:${p.resourceId ?? ""}:${p.revision ?? ""}`;
        return !existingKeys.has(key);
      });

      // Collect resource IDs that should be protected in BP21 Drive/Decisions holds.
      const desiredIds = new Set<string>([decision.id]);
      for (const pin of newPins) {
        if (pin.resourceId) desiredIds.add(pin.resourceId);
      }

      // Check which resource IDs are not yet covered by existing linked BP21 holds.
      let missingIds: string[] = [];
      if (retentionPort) {
        const covered = new Set<string>();
        const bp21Ids = new Set<string>();
        if (hold.holdId) bp21Ids.add(hold.holdId);
        for (const p of hold.pinnedMaterialVersions) {
          if (p.bp21HoldId) bp21Ids.add(p.bp21HoldId);
        }
        for (const bid of bp21Ids) {
          const bp21 = await retentionPort.getHold(context, bid).catch(() => undefined);
          if (bp21 && bp21.state === "active") {
            for (const rid of bp21.targetResources ?? []) covered.add(rid);
          }
        }
        missingIds = [...desiredIds].filter((rid) => !covered.has(rid));
      }

      let supplementalHoldId: string | undefined;
      if (retentionPort && missingIds.length > 0) {
        const sup = await retentionPort
          .createHold(context, {
            name: `Synced hold resources (${hold.projectId ?? hold.decisionId ?? hold.id})`.slice(0, 120),
            app: "all",
            targetResources: missingIds,
            reason: hold.reason,
          })
          .catch(() => undefined);
        supplementalHoldId = sup?.id;
      }

      const pinsToAppend: PinnedMaterialVersion[] = newPins.length > 0
        ? newPins.map((p) => (supplementalHoldId ? { ...p, bp21HoldId: supplementalHoldId } : p))
        : supplementalHoldId
          ? [
              {
                decisionId: decision.id,
                materialId: `decision:${decision.id}`,
                kind: "decision",
                title: decision.question.slice(0, 120),
                resourceType: "projects.decision",
                resourceId: decision.id,
                bp21HoldId: supplementalHoldId,
              },
            ]
          : [];

      if (pinsToAppend.length > 0) {
        await governanceRepository.putRetentionHold({
          ...hold,
          pinnedMaterialVersions: [...hold.pinnedMaterialVersions, ...pinsToAppend],
        });
      }
    }
  }

  async function checkRetention(
    context: ExecutionContext,
    input: { decisionId: string; materialResourceId?: string; materialRevision?: string; asOf?: string | number },
  ): Promise<DecisionRetentionCheckResult> {
    await requireGovernanceAdmin(context, "check decision retention and legal hold status");
    const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision) throw new WorkspaceError("not_found", `Decision "${input.decisionId}" not found.`);

    const asOfMs = parseTimestampMs(input.asOf, now());
    const [materials, evRows] = await Promise.all([
      projectRecordsRepository.listMaterials(context.workspace, decision.id),
      evidenceRepository
        ? evidenceRepository.listEvidence(context.workspace, decision.id, { includeSuperseded: true, limit: 1000 })
        : Promise.resolve([]),
    ]);
    const livePinned = collectPinnedMaterials(
      [decision],
      new Map([[decision.id, materials]]),
      new Map([[decision.id, evRows]]),
    );

    // 1. Check decision_retention_holds (decision-level OR project-level holds!).
    const activeLocalHolds = await governanceRepository.listActiveHoldsForDecisionOrProject(
      context.workspace,
      decision.id,
      decision.projectId,
    );
    const holdIds = new Set<string>();
    const combinedPinned: PinnedMaterialVersion[] = [...livePinned];
    const seenPinKey = new Set(livePinned.map((p) => `${p.decisionId}:${p.materialId}:${p.revision ?? ""}`));

    for (const h of activeLocalHolds) {
      holdIds.add(h.id);
      if (h.holdId) holdIds.add(h.holdId);
      for (const pin of h.pinnedMaterialVersions) {
        if (pin.bp21HoldId) holdIds.add(pin.bp21HoldId);
        const k = `${pin.decisionId}:${pin.materialId}:${pin.revision ?? ""}`;
        if (!seenPinKey.has(k)) {
          seenPinKey.add(k);
          combinedPinned.push(pin);
        }
      }
    }

    // 2. Check BP21 RETENTION_PORT for active holds (always win over retention expiry!) and org-wide rules.
    const retentionPort = options.retention?.();
    let bp21Decision: { allowed: boolean; blockedBy: "hold" | "rule" | null; holdId?: string; ruleId?: string; reason?: string } | undefined;
    if (retentionPort) {
      bp21Decision = await retentionPort.canDeleteByPolicy(context, {
        app: "projects",
        resourceId: decision.id,
        ...(decision.projectId ? { containerId: decision.projectId } : {}),
        ...(decision.typeId ? { scope: decision.typeId } : {}),
        userIds: [decision.ownerId, ...decision.deciderIds],
        createdAt: decision.createdAt,
        asOf: asOfMs,
      });
      if (!bp21Decision.allowed && bp21Decision.blockedBy === "hold" && bp21Decision.holdId) {
        holdIds.add(bp21Decision.holdId);
      }
      // If caller asked about a specific cited material version, check Drive/all holds too.
      if (input.materialResourceId) {
        const matCheck = await retentionPort.canDeleteByPolicy(context, {
          app: "drive",
          resourceId: input.materialResourceId,
          ...(decision.projectId ? { containerId: decision.projectId } : {}),
          createdAt: decision.createdAt,
          asOf: asOfMs,
        });
        if (!matCheck.allowed && matCheck.blockedBy === "hold" && matCheck.holdId) {
          holdIds.add(matCheck.holdId);
        }
      }
    }

    if (holdIds.size > 0) {
      const materialNote = input.materialResourceId
        ? ` including pinned material ${input.materialResourceId}${input.materialRevision ? `@${input.materialRevision}` : ""}`
        : "";
      return {
        decisionId: decision.id,
        allowed: false,
        blockedBy: "hold",
        holdIds: [...holdIds],
        protectedScopes: ["decision", "rationale", "evidence", "pinned_materials"],
        pinnedMaterialVersions: combinedPinned,
        reason: `Deletion blocked by active legal hold (${[...holdIds].join(", ")}): decision, rationale, evidence, and pinned material versions${materialNote} are retained past retention expiry.`,
        litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
      };
    }

    // 3. Evaluate org-wide BP21 `keep` / blocking retention rules BEFORE type-level `expire` rules
    //    so a short type-level expiry NEVER defeats an org-wide `keep` rule (Finding 7)!
    if (bp21Decision && !bp21Decision.allowed) {
      return {
        decisionId: decision.id,
        allowed: false,
        blockedBy: bp21Decision.blockedBy,
        holdIds: [],
        ...(bp21Decision.ruleId ? { ruleId: bp21Decision.ruleId } : {}),
        protectedScopes: ["decision", "rationale", "evidence", "pinned_materials"],
        pinnedMaterialVersions: combinedPinned,
        reason: bp21Decision.reason ?? "Blocked by organization retention rule.",
        litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
      };
    }

    // 4. Check type-level retentionRuleId if configured.
    if (decision.typeId && retentionPort) {
      const dtype = await typesService.findTypeByIdOrSlug(context.workspace, decision.typeId);
      if (dtype?.retentionRuleId) {
        const rule = await retentionPort.getRule(context, dtype.retentionRuleId);
        if (rule && rule.enabled) {
          const ageMs = Math.max(0, asOfMs - decision.createdAt);
          if (rule.action === "keep" && (rule.retentionDays === 0 || ageMs < rule.retentionDays * DAY_MS)) {
            return {
              decisionId: decision.id,
              allowed: false,
              blockedBy: "rule",
              holdIds: [],
              ruleId: rule.id,
              protectedScopes: ["decision", "rationale", "evidence", "pinned_materials"],
              pinnedMaterialVersions: combinedPinned,
              reason: `Blocked by retention rule "${rule.name}" (${rule.retentionDays === 0 ? "keep indefinitely" : `${rule.retentionDays} days`}).`,
              litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
            };
          }
          if (rule.action === "expire" && ageMs < rule.retentionDays * DAY_MS) {
            return {
              decisionId: decision.id,
              allowed: false,
              blockedBy: "rule",
              holdIds: [],
              ruleId: rule.id,
              protectedScopes: ["decision", "rationale", "evidence", "pinned_materials"],
              pinnedMaterialVersions: combinedPinned,
              reason: `Blocked by retention rule "${rule.name}": decision has not reached its ${rule.retentionDays}-day expiry period.`,
              litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
            };
          }
          if (rule.action === "expire" && ageMs >= rule.retentionDays * DAY_MS) {
            return {
              decisionId: decision.id,
              allowed: true,
              blockedBy: null,
              holdIds: [],
              ruleId: rule.id,
              protectedScopes: [],
              pinnedMaterialVersions: combinedPinned,
              reason: `Allowed by retention rule "${rule.name}" (${rule.retentionDays} days elapsed and no active legal holds).`,
              litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
            };
          }
        }
      }
    }

    return {
      decisionId: decision.id,
      allowed: true,
      blockedBy: null,
      holdIds: [],
      ...(bp21Decision?.ruleId ? { ruleId: bp21Decision.ruleId } : {}),
      protectedScopes: [],
      pinnedMaterialVersions: combinedPinned,
      reason: bp21Decision?.reason ?? "No active legal hold or retention rule blocks deletion.",
      litigationDiscoveryNotice: LITIGATION_DISCOVERY_NOTICE,
    };
  }

  return {
    scheduleAfterDecided,
    cancelOpenReviewsOnReopen,
    scheduleReview,
    triggerDueReviews,
    getReview,
    listReviews,
    completeReview,
    getContextCompleteness,
    placeHold,
    releaseHold,
    listHolds,
    checkRetention,
    isDecisionUnderActiveHold,
    assertDecisionNotUnderLegalHold,
    syncResourceIntoActiveHolds,
  };
}
