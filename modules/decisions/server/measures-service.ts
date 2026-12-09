import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionRecord, DecisionSourcePath } from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type {
  DecisionTraceExportEvidenceEntry,
  DecisionTraceExportPort,
  DecisionTraceExportRecord,
} from "@open-workspace/server-core/decisions";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  applyComplementarySuppression,
  getMinimumGroupSize,
  smallGroupMessage,
  suppressSmallGroup,
  type MinimumGroupSizeService,
} from "@open-workspace/server-core/privacy";
import {
  materializeEvidenceItem,
  type DecisionEvidenceRepository,
  type StoredDecisionEvidence,
} from "./evidence-repository.ts";
import type { DecisionsGovernanceRepository, StoredDecisionReview } from "./governance-repository.ts";
import {
  materializeAction,
  materializeMaterial,
  materializeOptions,
  type DecisionsRepository,
  type StoredDecision,
  type StoredDecisionAction,
} from "./repository.ts";
import type { DecisionReviewGovernanceService } from "./review-service.ts";
import { ADMIN_DECISIONS_PRIVILEGE, type DecisionTypesService } from "./types-service.ts";

/*
 * BP76 — Decision Value Measures with S.1 Suppression & Zero Individual Scoring (Z.9, Z.11; DEC-BP-043, DEC-BP-045, DEC-BP-AT-07)
 * plus `DECISION_TRACE_EXPORT_PORT` provider for BP54 decision-trace datasets (Z.17 E.13).
 *
 * STRICT PRIVACY INVARIANT (DEC-BP-043, DEC-BP-AT-07, ADR 0077):
 * - NEVER accepts a user/person filter, NEVER groups by person, NEVER ranks or compares individuals.
 * - Aggregates strictly by decisionTypeId, departmentId, and processId under S.1 minimum group size
 *   (default 10, hard floor 5) + complementary suppression preventing total-minus-department and
 *   parent-minus-child differencing.
 * - Works 100% with zero AI model configured (Part P.3).
 */

export const DECISION_MEASURES_RESOURCE = "decisions.measures";
export const ADMIN_REPORTS_READ_PRIVILEGE = "admin.reports.read";

export interface DecisionValueMetrics {
  decisionCount: number;
  decidedCount: number;
  leadTimeMs: number | null;
  deciderWaitTimeMs: number | null;
  carryOutTimeMs: number | null;
  reopenedShare: number;
  withBriefShare: number;
  withRationaleShare: number;
  withReviewShare: number;
  reviewVerdicts: {
    completedCount: number;
    keptShare: number;
    adjustedShare: number;
    reversedShare: number;
  };
  outcomes: {
    achievedCount: number;
    failedCount: number;
    inProgressCount: number;
    unknownCount: number;
    achievedShareExcludingUnknown: number | null;
    unknownShare: number;
  };
  contextCompleteness: {
    averageScore: number;
    completeShare: number;
    partialShare: number;
  };
  byAccumulationPath: {
    structured: { count: number; share: number };
    manual: { count: number; share: number };
    outside_agent: { count: number; share: number };
    model: { count: number; share: number };
  };
  agentDecisions: {
    totalCount: number;
    withReviewCount: number;
    withoutReviewCount: number;
    withReviewShare: number;
    withoutReviewShare: number;
    reviewerModifyOrDeclineRate: number | null;
  };
}

export interface GatedDecisionCohortRow {
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  message?: string;
  metrics: DecisionValueMetrics | null;
}

export interface DepartmentDecisionMeasuresRow extends GatedDecisionCohortRow {
  departmentId: string;
  departmentName: string;
}

export interface DecisionTypeMeasuresRow extends GatedDecisionCohortRow {
  decisionTypeId: string;
  decisionTypeName: string;
}

export interface DecisionMeasuresSummary {
  workspace: string;
  minimumGroupSize: number;
  privacyNotice: string;
  filters: {
    decisionTypeId?: string;
    departmentId?: string;
    processId?: string;
    from?: string;
    to?: string;
  };
  overall: GatedDecisionCohortRow;
  byDepartment: DepartmentDecisionMeasuresRow[];
  byDecisionType: DecisionTypeMeasuresRow[];
  guardrailMetrics: {
    suppressed: boolean;
    reopenedShare: number | null;
    unknownOutcomeShare: number | null;
    agentReviewerModifyOrDeclineRate: number | null;
    deciderWaitTimeMs: number | null;
  };
}

export interface DecisionMeasuresInput {
  decisionTypeId?: string;
  departmentId?: string;
  processId?: string;
  from?: string | number;
  to?: string | number;
  includeDescendants?: boolean;
}

export interface DecisionMeasuresServiceOptions {
  decisionsRepository: DecisionsRepository;
  governanceRepository: DecisionsGovernanceRepository;
  evidenceRepository?: DecisionEvidenceRepository;
  typesService: DecisionTypesService;
  reviewService: DecisionReviewGovernanceService;
  memberships?: Memberships;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
}

const PRIVACY_NOTICE =
  "Aggregated strictly by decision type, department, and process under S.1 minimum group size and complementary suppression. No individual scoring, ranking, or comparison is computed or exposed.";

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function parseOptionalTime(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.trunc(raw));
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed));
  }
  throw new WorkspaceError("invalid_input", `Invalid filter timestamp: ${String(raw)}`);
}

function participantsOfDecision(d: StoredDecision): string[] {
  const ids = new Set<string>();
  if (d.ownerId) ids.add(d.ownerId);
  if (d.decidedBy) ids.add(d.decidedBy);
  for (const id of d.deciderIds) ids.add(id);
  for (const id of d.consultedIds) ids.add(id);
  for (const id of d.informedIds) ids.add(id);
  return [...ids];
}

function computeMetricsForDecisions(
  decisions: readonly StoredDecision[],
  actionsByDecision: ReadonlyMap<string, readonly StoredDecisionAction[]>,
  reviewsByDecision: ReadonlyMap<string, readonly StoredDecisionReview[]>,
): DecisionValueMetrics {
  const decisionCount = decisions.length;
  const decided = decisions.filter((d) => Boolean(d.decidedAt));
  const decidedCount = decided.length;

  let leadTotalMs = 0;
  let leadSamples = 0;
  let deciderWaitTotalMs = 0;
  let deciderWaitSamples = 0;
  let carryOutTotalMs = 0;
  let carryOutSamples = 0;

  let reopenedCount = 0;
  let withBriefCount = 0;
  let withRationaleCount = 0;
  let withCompletedReviewCount = 0;
  let verdictKept = 0;
  let verdictAdjusted = 0;
  let verdictReversed = 0;

  let outcomesAchieved = 0;
  let outcomesFailed = 0;
  let outcomesInProgress = 0;
  let outcomesUnknown = 0;

  let completenessSum = 0;
  let completeCount = 0;
  let partialCount = 0;

  const pathCounts: Record<DecisionSourcePath, number> = {
    structured: 0,
    manual: 0,
    outside_agent: 0,
    model: 0,
  };

  let agentWithReviewCount = 0;
  let agentWithoutReviewCount = 0;
  let agentReviewerReviewedCount = 0;
  let agentReviewerModifiedOrDeclinedCount = 0;

  for (const d of decisions) {
    pathCounts[d.sourcePath] = (pathCounts[d.sourcePath] ?? 0) + 1;

    const score = d.contextCompleteness?.score ?? 1;
    const isPartial = Boolean(d.contextCompleteness?.partialOutsideWorkspace)
      || (d.contextCompleteness?.knownGaps?.length ?? 0) > 0;
    completenessSum += score;
    if (isPartial) partialCount += 1;
    else completeCount += 1;

    const hasBrief = Boolean(
      d.fields?.briefId
      || d.fields?.briefSummary
      || d.agentDecision?.briefId
      || d.recommendations.some((r) => Boolean(r.strongestCounterArgument || r.whatWouldChangeIt)),
    );
    if (hasBrief) withBriefCount += 1;

    if (d.decidedAt) {
      const decidedMs = Date.parse(d.decidedAt);
      if (Number.isFinite(decidedMs) && decidedMs >= d.createdAt) {
        leadTotalMs += decidedMs - d.createdAt;
        leadSamples += 1;
      }
      const stages = d.time?.stageDurationsMs;
      if (stages && (stages.waiting_person !== undefined || stages.waiting_approval !== undefined)) {
        deciderWaitTotalMs += (stages.waiting_person ?? 0) + (stages.waiting_approval ?? 0);
        deciderWaitSamples += 1;
      } else if (Number.isFinite(decidedMs) && decidedMs >= d.createdAt) {
        // Fallback: separate decider wait time conservatively as decided - created when no finer stage split exists.
        deciderWaitTotalMs += decidedMs - d.createdAt;
        deciderWaitSamples += 1;
      }

      if (d.reopenCount > 0) reopenedCount += 1;
      if (d.rationale && d.rationale.trim().length > 0) withRationaleCount += 1;

      const revs = reviewsByDecision.get(d.id) ?? [];
      const completedRev = revs.find((r) => r.status === "completed");
      if (completedRev) {
        withCompletedReviewCount += 1;
        if (completedRev.verdict === "kept") verdictKept += 1;
        else if (completedRev.verdict === "adjusted") verdictAdjusted += 1;
        else if (completedRev.verdict === "reversed") verdictReversed += 1;
      }

      const actions = actionsByDecision.get(d.id) ?? [];
      let earliestCompletedAt: number | undefined;
      for (const act of actions) {
        if (act.completedAt && Number.isFinite(decidedMs) && act.completedAt >= decidedMs) {
          earliestCompletedAt = earliestCompletedAt === undefined
            ? act.completedAt
            : Math.max(earliestCompletedAt, act.completedAt);
        }
        if (act.gradedOutcome === "unknown") outcomesUnknown += 1;
        else if (act.gradedOutcome === "completed_in_business_terms") outcomesAchieved += 1;
        else if (act.status === "failed" || act.status === "cancelled") outcomesFailed += 1;
        else outcomesInProgress += 1;
      }
      for (const step of d.outcomeSteps) {
        if (step.gradedOutcome === "unknown" || step.status === "unknown") outcomesUnknown += 1;
        else if (step.gradedOutcome === "completed_in_business_terms" || step.status === "completed") outcomesAchieved += 1;
        else if (step.status === "failed") outcomesFailed += 1;
        else outcomesInProgress += 1;
      }
      if (earliestCompletedAt !== undefined && Number.isFinite(decidedMs)) {
        carryOutTotalMs += earliestCompletedAt - decidedMs;
        carryOutSamples += 1;
      }
    }

    // Z.3a agent decision shares & reviewer modify/decline rate.
    if (d.agentDecision) {
      if (d.agentDecision.mode === "with_review") {
        agentWithReviewCount += 1;
        agentReviewerReviewedCount += 1;
      } else if (d.agentDecision.mode === "without_review") {
        agentWithoutReviewCount += 1;
      }
      if (d.reopenCount > 0 || d.fields?.agentReviewerModified === true) {
        agentReviewerModifiedOrDeclinedCount += 1;
      }
    } else if (d.fields?.agentReviewDeclinedCount && typeof d.fields.agentReviewDeclinedCount === "number") {
      agentReviewerReviewedCount += d.fields.agentReviewDeclinedCount;
      agentReviewerModifiedOrDeclinedCount += d.fields.agentReviewDeclinedCount;
    }
    for (const rec of d.recommendations) {
      if (rec.byKind === "agent" && rec.adoptionLabel) {
        if (rec.adoptionLabel === "modified_then_adopted" || rec.adoptionLabel === "not_adopted") {
          agentReviewerReviewedCount += 1;
          agentReviewerModifiedOrDeclinedCount += 1;
        } else if (rec.adoptionLabel === "adopted") {
          agentReviewerReviewedCount += 1;
        }
      }
    }
  }

  const knownOutcomeDenom = outcomesAchieved + outcomesFailed + outcomesInProgress;
  const totalOutcomeEntries = knownOutcomeDenom + outcomesUnknown;
  const totalAgentDecisions = agentWithReviewCount + agentWithoutReviewCount;

  const shareOf = (num: number, den: number) => (den > 0 ? round4(num / den) : 0);

  return {
    decisionCount,
    decidedCount,
    leadTimeMs: leadSamples > 0 ? Math.round(leadTotalMs / leadSamples) : null,
    deciderWaitTimeMs: deciderWaitSamples > 0 ? Math.round(deciderWaitTotalMs / deciderWaitSamples) : null,
    carryOutTimeMs: carryOutSamples > 0 ? Math.round(carryOutTotalMs / carryOutSamples) : null,
    reopenedShare: shareOf(reopenedCount, decidedCount),
    withBriefShare: shareOf(withBriefCount, decisionCount),
    withRationaleShare: shareOf(withRationaleCount, decidedCount),
    withReviewShare: shareOf(withCompletedReviewCount, decidedCount),
    reviewVerdicts: {
      completedCount: withCompletedReviewCount,
      keptShare: shareOf(verdictKept, withCompletedReviewCount),
      adjustedShare: shareOf(verdictAdjusted, withCompletedReviewCount),
      reversedShare: shareOf(verdictReversed, withCompletedReviewCount),
    },
    outcomes: {
      achievedCount: outcomesAchieved,
      failedCount: outcomesFailed,
      inProgressCount: outcomesInProgress,
      unknownCount: outcomesUnknown,
      achievedShareExcludingUnknown: knownOutcomeDenom > 0 ? round4(outcomesAchieved / knownOutcomeDenom) : null,
      unknownShare: shareOf(outcomesUnknown, totalOutcomeEntries),
    },
    contextCompleteness: {
      averageScore: decisionCount > 0 ? round4(completenessSum / decisionCount) : 1,
      completeShare: shareOf(completeCount, decisionCount),
      partialShare: shareOf(partialCount, decisionCount),
    },
    byAccumulationPath: {
      structured: { count: pathCounts.structured, share: shareOf(pathCounts.structured, decisionCount) },
      manual: { count: pathCounts.manual, share: shareOf(pathCounts.manual, decisionCount) },
      outside_agent: { count: pathCounts.outside_agent, share: shareOf(pathCounts.outside_agent, decisionCount) },
      model: { count: pathCounts.model, share: shareOf(pathCounts.model, decisionCount) },
    },
    agentDecisions: {
      totalCount: totalAgentDecisions,
      withReviewCount: agentWithReviewCount,
      withoutReviewCount: agentWithoutReviewCount,
      withReviewShare: shareOf(agentWithReviewCount, decidedCount),
      withoutReviewShare: shareOf(agentWithoutReviewCount, decidedCount),
      reviewerModifyOrDeclineRate: agentReviewerReviewedCount > 0
        ? round4(agentReviewerModifiedOrDeclinedCount / agentReviewerReviewedCount)
        : null,
    },
  };
}

function gateCohort(headcount: number, minSize: number, metrics: DecisionValueMetrics): GatedDecisionCohortRow {
  const gated = suppressSmallGroup(headcount, minSize, { metrics });
  if (gated.suppressed) {
    return {
      suppressed: true,
      headcount: gated.headcount,
      minimumGroupSize: gated.minimumGroupSize,
      message: gated.message,
      metrics: null,
    };
  }
  return {
    suppressed: false,
    headcount: gated.headcount,
    minimumGroupSize: gated.minimumGroupSize,
    metrics: gated.metrics,
  };
}

export interface DecisionMeasuresService {
  getMeasuresSummary(context: ExecutionContext, input?: DecisionMeasuresInput): Promise<DecisionMeasuresSummary>;
  traceExportPort: DecisionTraceExportPort;
}

export function createDecisionMeasuresService(options: DecisionMeasuresServiceOptions): DecisionMeasuresService {
  const {
    decisionsRepository,
    governanceRepository,
    evidenceRepository,
    typesService,
    reviewService,
    memberships,
  } = options;

  async function requireReportingAdmin(context: ExecutionContext): Promise<void> {
    if (context.actor.kind === "system") return;
    if (context.role === "guest" || context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Only authorized administrators can read decision value measures.");
    }
    if (isUnrestrictedOrgAdmin(context) || administers(context.role) || context.scopes.includes("admin")) return;
    const privs = options.adminPrivileges?.();
    if (privs) {
      const scope = await privs.scopeForPrivileges(context, [ADMIN_DECISIONS_PRIVILEGE, ADMIN_REPORTS_READ_PRIVILEGE]);
      if (scope) return;
    }
    throw new WorkspaceError(
      "forbidden",
      `Administrator privilege "${ADMIN_DECISIONS_PRIVILEGE}" or "${ADMIN_REPORTS_READ_PRIVILEGE}" is required to view decision value measures.`,
    );
  }

  async function getMeasuresSummary(
    context: ExecutionContext,
    input: DecisionMeasuresInput = {},
  ): Promise<DecisionMeasuresSummary> {
    await requireReportingAdmin(context);

    const minSize = await getMinimumGroupSize(options.minimumGroupSize?.(), context.workspace);
    const fromMs = parseOptionalTime(input.from);
    const toMs = parseOptionalTime(input.to);
    const includeDescendants = input.includeDescendants ?? true;

    const [allDecisionsRaw, allTypes, allReviews, departmentsRaw, allMembersRaw] = await Promise.all([
      decisionsRepository.listDecisions(context.workspace, { limit: 2000 }),
      governanceRepository.listTypes(context.workspace),
      governanceRepository.listReviews(context.workspace, { limit: 2000 }),
      memberships?.listDepartments?.(context.workspace).catch(() => []) ?? Promise.resolve([]),
      memberships?.listMembersForReview?.(context.workspace).catch(() => []) ?? Promise.resolve([]),
    ]);

    const activeMemberIds = new Set<string>(
      allMembersRaw.filter((m) => m.state === "active" && m.role !== "guest").map((m) => m.userId),
    );
    if (activeMemberIds.size === 0 && memberships?.memberIds) {
      for (const uid of await memberships.memberIds(context.workspace).catch(() => [])) {
        activeMemberIds.add(uid);
      }
    }

    const matchingDeptIds = new Set<string>();
    if (input.departmentId) {
      matchingDeptIds.add(input.departmentId);
      if (includeDescendants) {
        const target = departmentsRaw.find((d) => d.id === input.departmentId);
        if (target) {
          const prefix = `${target.displayPath}/`;
          for (const d of departmentsRaw) {
            if (d.displayPath.startsWith(prefix)) matchingDeptIds.add(d.id);
          }
        }
      }
    }

    // Resolve type filter by id or slug.
    const typeLookup = new Map<string, string>();
    const typeNameMap = new Map<string, string>();
    for (const t of allTypes) {
      typeLookup.set(t.id, t.id);
      typeLookup.set(t.slug, t.id);
      typeNameMap.set(t.id, t.name);
      typeNameMap.set(t.slug, t.name);
    }
    const resolvedFilterTypeId = input.decisionTypeId ? (typeLookup.get(input.decisionTypeId) ?? input.decisionTypeId) : undefined;

    const filteredDecisions = allDecisionsRaw.filter((d) => {
      if (fromMs !== undefined && d.createdAt < fromMs) return false;
      if (toMs !== undefined && d.createdAt > toMs) return false;
      if (resolvedFilterTypeId) {
        const canonical = d.typeId ? (typeLookup.get(d.typeId) ?? d.typeId) : undefined;
        if (canonical !== resolvedFilterTypeId && d.typeId !== input.decisionTypeId) return false;
      }
      if (input.departmentId && (!d.departmentId || !matchingDeptIds.has(d.departmentId))) return false;
      if (input.processId) {
        const decProcess = typeof d.fields?.processId === "string"
          ? d.fields.processId
          : typeof d.fields?.processSlug === "string"
            ? d.fields.processSlug
            : undefined;
        if (decProcess !== input.processId) return false;
      }
      return true;
    });

    const actionsByDecision = new Map<string, StoredDecisionAction[]>();
    await Promise.all(
      filteredDecisions.map(async (d) => {
        actionsByDecision.set(d.id, await decisionsRepository.listActions(context.workspace, d.id));
      }),
    );

    const reviewsByDecision = new Map<string, StoredDecisionReview[]>();
    for (const r of allReviews) {
      const list = reviewsByDecision.get(r.decisionId) ?? [];
      list.push(r);
      reviewsByDecision.set(r.decisionId, list);
    }

    // Determine overall cohort user set.
    let overallPool: Set<string>;
    if (input.departmentId) {
      const deptMembers = await memberships?.departmentMemberUserIds?.(context.workspace, input.departmentId, includeDescendants).catch(() => []) ?? [];
      overallPool = new Set<string>(deptMembers);
      if (overallPool.size === 0) {
        for (const d of filteredDecisions) {
          for (const uid of participantsOfDecision(d)) overallPool.add(uid);
        }
      }
    } else if (activeMemberIds.size > 0) {
      overallPool = new Set<string>(activeMemberIds);
    } else {
      overallPool = new Set<string>();
      for (const d of filteredDecisions) {
        for (const uid of participantsOfDecision(d)) overallPool.add(uid);
      }
    }

    const overallMetrics = computeMetricsForDecisions(filteredDecisions, actionsByDecision, reviewsByDecision);
    const overall = gateCohort(overallPool.size, minSize, overallMetrics);

    // Department breakdown with full S.1 minimum group size + complementary suppression (DEC-BP-AT-07).
    const deptIdsSeen = new Set<string>(departmentsRaw.map((d) => d.id));
    for (const d of filteredDecisions) {
      if (d.departmentId) deptIdsSeen.add(d.departmentId);
    }
    const deptList = [...deptIdsSeen]
      .filter((id) => !input.departmentId || matchingDeptIds.has(id))
      .map((id) => {
        const meta = departmentsRaw.find((d) => d.id === id);
        return {
          id,
          name: meta?.displayPath || meta?.name || id,
          displayPath: meta?.displayPath || id,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const deptEntries: Array<{
      row: DepartmentDecisionMeasuresRow;
      userIds: Set<string>;
      suppress: () => DepartmentDecisionMeasuresRow;
    }> = [];

    for (const dept of deptList) {
      const descIds = new Set<string>([dept.id]);
      if (includeDescendants) {
        const prefix = `${dept.displayPath}/`;
        for (const other of departmentsRaw) {
          if (other.displayPath.startsWith(prefix)) descIds.add(other.id);
        }
      }
      const deptDecisions = filteredDecisions.filter((d) => d.departmentId && descIds.has(d.departmentId));
      const dirUsers = await memberships?.departmentMemberUserIds?.(context.workspace, dept.id, includeDescendants).catch(() => []) ?? [];
      const userSet = new Set<string>(dirUsers);
      if (userSet.size === 0) {
        for (const d of deptDecisions) {
          for (const uid of participantsOfDecision(d)) userSet.add(uid);
        }
      }
      // Ensure overallPool includes every department member so complementary suppression compares subsets accurately.
      for (const uid of userSet) overallPool.add(uid);

      const metrics = computeMetricsForDecisions(deptDecisions, actionsByDecision, reviewsByDecision);
      const gated = gateCohort(userSet.size, minSize, metrics);
      deptEntries.push({
        row: {
          departmentId: dept.id,
          departmentName: dept.name,
          ...gated,
        },
        userIds: userSet,
        suppress: () => ({
          departmentId: dept.id,
          departmentName: dept.name,
          suppressed: true,
          headcount: userSet.size,
          minimumGroupSize: minSize,
          message: smallGroupMessage(minSize),
          metrics: null,
        }),
      });
    }

    const byDepartment = applyComplementarySuppression(overallPool, minSize, deptEntries);

    // Decision-type breakdown under S.1 minimum group size.
    const byTypeGroups = new Map<string, StoredDecision[]>();
    for (const d of filteredDecisions) {
      const key = d.typeId ? (typeLookup.get(d.typeId) ?? d.typeId) : "untyped";
      const list = byTypeGroups.get(key) ?? [];
      list.push(d);
      byTypeGroups.set(key, list);
    }
    const byDecisionType: DecisionTypeMeasuresRow[] = [];
    for (const [typeKey, groupDecisions] of [...byTypeGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const cohortUsers = new Set<string>();
      for (const d of groupDecisions) {
        for (const uid of participantsOfDecision(d)) cohortUsers.add(uid);
      }
      // When no department filter narrows the cohort and workspace member pool >= minSize,
      // type measures over org-wide cohort use distinct participants when smaller than org pool?
      // Wait: to strictly protect small cohorts, use the actual distinct participant count if > 0
      // UNLESS overall org pool is already visible and cohortUsers >= minSize. Using cohortUsers.size
      // guarantees a type touched by only 4 people is suppressed under S.1!
      const typeHeadcount = cohortUsers.size;
      const metrics = computeMetricsForDecisions(groupDecisions, actionsByDecision, reviewsByDecision);
      const gated = gateCohort(typeHeadcount, minSize, metrics);
      byDecisionType.push({
        decisionTypeId: typeKey,
        decisionTypeName: typeKey === "untyped" ? "Untyped" : (typeNameMap.get(typeKey) ?? typeKey),
        ...gated,
      });
    }

    return {
      workspace: context.workspace,
      minimumGroupSize: minSize,
      privacyNotice: PRIVACY_NOTICE,
      filters: {
        ...(input.decisionTypeId ? { decisionTypeId: input.decisionTypeId } : {}),
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
        ...(input.processId ? { processId: input.processId } : {}),
        ...(fromMs !== undefined ? { from: new Date(fromMs).toISOString() } : {}),
        ...(toMs !== undefined ? { to: new Date(toMs).toISOString() } : {}),
      },
      overall,
      byDepartment,
      byDecisionType,
      guardrailMetrics: {
        suppressed: overall.suppressed,
        reopenedShare: overall.metrics ? overall.metrics.reopenedShare : null,
        unknownOutcomeShare: overall.metrics ? overall.metrics.outcomes.unknownShare : null,
        agentReviewerModifyOrDeclineRate: overall.metrics ? overall.metrics.agentDecisions.reviewerModifyOrDeclineRate : null,
        deciderWaitTimeMs: overall.metrics ? overall.metrics.deciderWaitTimeMs : null,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // DECISION_TRACE_EXPORT_PORT for BP54 decision-trace datasets (Z.9, E.13)
  // ---------------------------------------------------------------------------

  function resolveEvidenceRootOrigins(items: readonly StoredDecisionEvidence[]): Map<string, string> {
    const byId = new Map(items.map((item) => [item.id, item]));
    const roots = new Map<string, string>();
    const resolveRoot = (id: string, visiting = new Set<string>()): string => {
      const cached = roots.get(id);
      if (cached) return cached;
      if (visiting.has(id)) return id;
      visiting.add(id);
      const item = byId.get(id);
      const parents = item?.provenance.wasDerivedFrom ?? [];
      if (!parents.length) {
        roots.set(id, id);
        return id;
      }
      const firstParent = parents[0]!;
      const root = byId.has(firstParent) ? resolveRoot(firstParent, visiting) : firstParent;
      roots.set(id, root);
      return root;
    };
    for (const item of items) resolveRoot(item.id);
    return roots;
  }

  function classifyDecisionAudience(decision: StoredDecision): "org_wide" | "restricted" {
    if (decision.sensitivityLabelId && decision.sensitivityLabelId.trim().length > 0) return "restricted";
    const f = decision.fields ?? {};
    if (f.confidential === true || f.restricted === true) return "restricted";
    const explicitAudience = typeof f.audience === "string" ? f.audience.trim().toLowerCase() : undefined;
    if (explicitAudience && explicitAudience !== "org_wide" && explicitAudience !== "organization") {
      return "restricted";
    }
    return "org_wide";
  }

  const traceExportPort: DecisionTraceExportPort = {
    async listTracesForDataset(context, filter = {}): Promise<DecisionTraceExportRecord[]> {
      const allDecisions = await decisionsRepository.listDecisions(context.workspace, {
        limit: Math.min(1000, filter.limit ?? 500),
      });
      const types = await governanceRepository.listTypes(context.workspace);
      const typeByIdOrSlug = new Map<string, { slug: string; name: string }>();
      for (const t of types) {
        typeByIdOrSlug.set(t.id, { slug: t.slug, name: t.name });
        typeByIdOrSlug.set(t.slug, { slug: t.slug, name: t.name });
      }

      const typeFilter = filter.decisionTypeIds?.length ? new Set(filter.decisionTypeIds) : undefined;
      const deptFilter = filter.departmentIds?.length ? new Set(filter.departmentIds) : undefined;

      const traces: DecisionTraceExportRecord[] = [];
      for (const stored of allDecisions) {
        if (filter.sinceMs !== undefined && stored.updatedAt < filter.sinceMs) continue;
        if (filter.untilMs !== undefined && stored.updatedAt > filter.untilMs) continue;
        if (typeFilter && (!stored.typeId || !typeFilter.has(stored.typeId))) continue;
        if (deptFilter && (!stored.departmentId || !deptFilter.has(stored.departmentId))) continue;

        const [opts, versions, materials, actions, rawEvidence, rawLabels, reviews, underHold] = await Promise.all([
          decisionsRepository.listOptions(context.workspace, stored.id),
          decisionsRepository.listOptionVersions(context.workspace, stored.id),
          decisionsRepository.listMaterials(context.workspace, stored.id),
          decisionsRepository.listActions(context.workspace, stored.id),
          evidenceRepository
            ? evidenceRepository.listEvidence(context.workspace, stored.id, { includeSuperseded: false, limit: 500 })
            : Promise.resolve([]),
          evidenceRepository
            ? evidenceRepository.listRecommendationLabels(context.workspace, stored.id)
            : Promise.resolve([]),
          governanceRepository.listReviews(context.workspace, { decisionId: stored.id, limit: 20 }),
          reviewService.isDecisionUnderActiveHold(context, stored),
        ]);

        const rootMap = resolveEvidenceRootOrigins(rawEvidence);
        const evidence: DecisionTraceExportEvidenceEntry[] = rawEvidence.map((ev) => {
          const rootOriginId = rootMap.get(ev.id) ?? ev.id;
          return {
            item: materializeEvidenceItem(ev),
            rootOriginId,
            sameSourceGroupId: `same-source:${rootOriginId}`,
            isRestatement: rootOriginId !== ev.id,
          };
        });

        const decision: DecisionRecord = {
          id: stored.id,
          workspaceId: stored.workspaceId,
          question: stored.question,
          ...(stored.typeId ? { typeId: stored.typeId } : {}),
          state: stored.state,
          source: stored.source,
          ownerId: stored.ownerId,
          deciderIds: stored.deciderIds,
          consultedIds: stored.consultedIds,
          informedIds: stored.informedIds,
          ...(stored.departmentId ? { departmentId: stored.departmentId } : {}),
          ...(stored.projectId ? { projectId: stored.projectId } : {}),
          reversibility: stored.reversibility,
          scope: stored.scope,
          options: materializeOptions(opts, versions),
          recommendations: stored.recommendations,
          materials: materials.map(materializeMaterial),
          actions: actions.map(materializeAction),
          ...(stored.expectedOutcome ? { expectedOutcome: stored.expectedOutcome } : {}),
          outcomeSteps: stored.outcomeSteps,
          ...(stored.chosenOptionId && stored.decidedBy && stored.decidedAt
            ? {
                choice: {
                  optionId: stored.chosenOptionId,
                  ...(stored.chosenOptionVersion !== null ? { optionVersion: stored.chosenOptionVersion } : {}),
                  decidedBy: stored.decidedBy,
                  decidedByKind: stored.decidedByKind ?? "person",
                  decidedAt: stored.decidedAt,
                  ...(stored.rationale ? { rationale: stored.rationale } : {}),
                  ...(stored.rationaleDraftedByAi ? { rationaleDraftedByAi: true } : {}),
                  ...(stored.conditions.length ? { conditions: stored.conditions } : {}),
                  scope: stored.scope,
                  ...(stored.agentDecision ? { agentDecision: stored.agentDecision } : {}),
                },
              }
            : {}),
          time: stored.time,
          policiesApplied: stored.policiesApplied,
          exceptions: stored.exceptions,
          assumptions: stored.assumptions,
          dependsOnIds: stored.dependsOnIds,
          contextCompleteness: stored.contextCompleteness,
          ...(stored.sensitivityLabelId ? { sensitivityLabelId: stored.sensitivityLabelId } : {}),
          reopenCount: stored.reopenCount,
          ...(stored.fields ? { fields: stored.fields } : {}),
          createdAt: new Date(stored.createdAt).toISOString(),
          updatedAt: new Date(stored.updatedAt).toISOString(),
          version: stored.version,
        };

        const contributors = new Set<string>(participantsOfDecision(stored));
        for (const ev of rawEvidence) {
          if (ev.authorKind === "person" && ev.authorId) contributors.add(ev.authorId);
          if (ev.confirmedBy) contributors.add(ev.confirmedBy);
        }
        const typeMeta = stored.typeId ? typeByIdOrSlug.get(stored.typeId) : undefined;

        traces.push({
          decision,
          ...(typeMeta ? { typeSlug: typeMeta.slug, typeName: typeMeta.name } : {}),
          audience: classifyDecisionAudience(stored),
          underLegalHold: underHold,
          contributorUserIds: [...contributors],
          evidence,
          recommendationLabels: rawLabels.map((l) => ({
            id: l.id,
            recommendationId: l.recommendationId,
            optionId: l.optionId,
            recommendedVersion: l.recommendedVersion,
            chosenOptionId: l.chosenOptionId,
            ...(l.chosenVersion !== undefined ? { chosenVersion: l.chosenVersion } : {}),
            adoptionLabel: l.adoptionLabel,
            ...(l.preferencePair ? { preferencePair: l.preferencePair } : {}),
            byId: l.byId,
            byKind: l.byKind,
            ...(l.onBehalfOf ? { onBehalfOf: l.onBehalfOf } : {}),
            decidedAt: l.decidedAt,
          })),
          reviews: reviews.map((r) => ({
            id: r.id,
            status: r.status,
            ...(r.verdict ? { verdict: r.verdict } : {}),
            ...(r.reviewedAt !== null ? { reviewedAt: new Date(r.reviewedAt).toISOString() } : {}),
          })),
        });
      }

      return traces;
    },
  };

  return {
    getMeasuresSummary,
    traceExportPort,
  };
}
