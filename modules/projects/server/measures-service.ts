import type { DecisionBriefsRepository } from "./brief-repository.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionRecord, DecisionSourcePath } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type {
  DecisionTraceExportEvidenceEntry,
  DecisionTraceExportPort,
  DecisionTraceExportRecord,
} from "@open-workspace/server-core/projects";
import type { LearningGovernancePort } from "@open-workspace/server-core/learning";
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
import type { ProjectGovernanceRepository, StoredDecisionReview } from "./governance-repository.ts";
import {
  materializeAction,
  materializeMaterial,
  materializeOptions,
  type ProjectRecordsRepository,
  type StoredDecision,
  type StoredDecisionAction,
} from "./repository.ts";
import type { DecisionReviewGovernanceService } from "./review-service.ts";
import { ADMIN_PROJECT_GOVERNANCE_PRIVILEGE, type DecisionTypesService } from "./types-service.ts";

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

export const DECISION_MEASURES_RESOURCE = "projects.measures";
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
  projectRecordsRepository: ProjectRecordsRepository;
  governanceRepository: ProjectGovernanceRepository;
  briefsRepository?: DecisionBriefsRepository;
  evidenceRepository?: DecisionEvidenceRepository;
  typesService: DecisionTypesService;
  reviewService: DecisionReviewGovernanceService;
  memberships?: Memberships;
  learningGovernance?: () => LearningGovernancePort | undefined;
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
  briefedDecisionIds: ReadonlySet<string>,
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
      briefedDecisionIds.has(d.id)
      || d.fields?.briefId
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
        else if (step.gradedOutcome === "completed_in_business_terms") outcomesAchieved += 1;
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
    projectRecordsRepository,
    governanceRepository,
    evidenceRepository,
    typesService,
    reviewService,
    memberships,
  } = options;

  async function requireReportingAdmin(context: ExecutionContext): Promise<void> {
    if (context.actor.kind === "system") return;
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", "Delegated callers without administer permission cannot read decision value measures.");
    }
    if (context.role === "guest" || (context.actor.kind === "service" && !context.scopes.includes("admin"))) {
      throw new WorkspaceError("forbidden", "Only authorized administrators can read decision value measures.");
    }
    if (isUnrestrictedOrgAdmin(context)) return;
    const privs = options.adminPrivileges?.();
    if (privs) {
      if (await privs.isUnrestrictedAdmin(context)) return;
      const scope = await privs.scopeForPrivileges(context, [ADMIN_PROJECT_GOVERNANCE_PRIVILEGE, ADMIN_REPORTS_READ_PRIVILEGE]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError(
      "forbidden",
      `Organization-wide administrator privilege "${ADMIN_PROJECT_GOVERNANCE_PRIVILEGE}" or "${ADMIN_REPORTS_READ_PRIVILEGE}" is required to view decision value measures.`,
    );
  }

  async function listAllWorkspaceDecisions(workspaceId: string, maxRows = 5000): Promise<StoredDecision[]> {
    const out: StoredDecision[] = [];
    let beforeUpdatedAt: number | undefined;
    let beforeId: string | undefined;
    const pageSize = 500;
    while (out.length < maxRows) {
      const batch = await projectRecordsRepository.listDecisions(workspaceId, {
        ...(beforeUpdatedAt !== undefined ? { beforeUpdatedAt } : {}),
        ...(beforeId !== undefined ? { beforeId } : {}),
        limit: Math.min(pageSize, maxRows - out.length),
      });
      if (batch.length === 0) break;
      out.push(...batch);
      if (batch.length < pageSize) break;
      const last = batch[batch.length - 1]!;
      beforeUpdatedAt = last.updatedAt;
      beforeId = last.id;
    }
    return out;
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
    const hasNarrowingFilter = Boolean(
      input.decisionTypeId || input.processId || fromMs !== undefined || toMs !== undefined,
    );

    const [allDecisionsRaw, allTypes, allReviews, departmentsRaw, allMembersRaw] = await Promise.all([
      listAllWorkspaceDecisions(context.workspace),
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

    // Non-department narrowing filter applied first across all workspace decisions so full-hierarchy
    // complementary suppression sees every department consistently.
    const nonDeptFilteredDecisions = allDecisionsRaw.filter((d) => {
      if (fromMs !== undefined && d.createdAt < fromMs) return false;
      if (toMs !== undefined && d.createdAt > toMs) return false;
      if (resolvedFilterTypeId) {
        const canonical = d.typeId ? (typeLookup.get(d.typeId) ?? d.typeId) : undefined;
        if (canonical !== resolvedFilterTypeId && d.typeId !== input.decisionTypeId) return false;
      }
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

    const filteredDecisions = input.departmentId
      ? nonDeptFilteredDecisions.filter((d) => d.departmentId && matchingDeptIds.has(d.departmentId))
      : nonDeptFilteredDecisions;

    const briefedDecisionIds = new Set(await options.briefsRepository?.listBriefedDecisionIds(context.workspace));
    const actionsByDecision = new Map<string, StoredDecisionAction[]>();
    await Promise.all(
      nonDeptFilteredDecisions.map(async (d) => {
        actionsByDecision.set(d.id, await projectRecordsRepository.listActions(context.workspace, d.id));
      }),
    );

    const reviewsByDecision = new Map<string, StoredDecisionReview[]>();
    for (const r of allReviews) {
      const list = reviewsByDecision.get(r.decisionId) ?? [];
      list.push(r);
      reviewsByDecision.set(r.decisionId, list);
    }

    // Step 1: Build FULL workspace member pool & FULL department hierarchy FIRST (before evaluating `overall`)
    // so total-minus-department & parent-minus-child complementary suppression cannot be bypassed by
    // filtering to a single large sibling or parent department!
    const allDeptIdsSeen = new Set<string>(departmentsRaw.map((d) => d.id));
    for (const d of allDecisionsRaw) {
      if (d.departmentId) allDeptIdsSeen.add(d.departmentId);
    }
    const allDeptList = [...allDeptIdsSeen]
      .map((id) => {
        const meta = departmentsRaw.find((d) => d.id === id);
        return {
          id,
          name: meta?.displayPath || meta?.name || id,
          displayPath: meta?.displayPath || id,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const fullWorkspacePool = new Set<string>(activeMemberIds);
    const deptDirPoolMap = new Map<string, Set<string>>();
    const deptFilteredPoolMap = new Map<string, Set<string>>();
    const deptDecisionsMap = new Map<string, StoredDecision[]>();

    for (const dept of allDeptList) {
      const descIds = new Set<string>([dept.id]);
      if (includeDescendants) {
        const prefix = `${dept.displayPath}/`;
        for (const other of departmentsRaw) {
          if (other.displayPath.startsWith(prefix)) descIds.add(other.id);
        }
      }
      const deptDecisions = nonDeptFilteredDecisions.filter((d) => d.departmentId && descIds.has(d.departmentId));
      deptDecisionsMap.set(dept.id, deptDecisions);

      const dirUsers = await memberships?.departmentMemberUserIds?.(context.workspace, dept.id, includeDescendants).catch(() => []) ?? [];
      const dirSet = new Set<string>(dirUsers);
      if (dirSet.size === 0) {
        for (const d of allDecisionsRaw.filter((x) => x.departmentId && descIds.has(x.departmentId))) {
          for (const uid of participantsOfDecision(d)) dirSet.add(uid);
        }
      }
      for (const uid of dirSet) fullWorkspacePool.add(uid);
      deptDirPoolMap.set(dept.id, dirSet);

      const filteredPartSet = new Set<string>();
      for (const d of deptDecisions) {
        for (const uid of participantsOfDecision(d)) filteredPartSet.add(uid);
      }
      // Under narrowing filters, bound each department's cohort by the distinct participants of filtered decisions!
      const effectiveDeptSet = hasNarrowingFilter
        ? (dirSet.size > 0 && filteredPartSet.size > dirSet.size ? dirSet : filteredPartSet)
        : dirSet;
      deptFilteredPoolMap.set(dept.id, effectiveDeptSet);
    }
    if (fullWorkspacePool.size === 0) {
      for (const d of allDecisionsRaw) {
        for (const uid of participantsOfDecision(d)) fullWorkspacePool.add(uid);
      }
    }

    // Run full-workspace complementary suppression on directory pools (catches parent-minus-child & total-minus-dept).
    const fullDirDeptEntries = allDeptList.map((dept) => {
      const userSet = deptDirPoolMap.get(dept.id) ?? new Set<string>();
      const deptDecisions = deptDecisionsMap.get(dept.id) ?? [];
      const metrics = computeMetricsForDecisions(deptDecisions, actionsByDecision, briefedDecisionIds, reviewsByDecision);
      const gated = gateCohort(userSet.size, minSize, metrics);
      return {
        row: {
          departmentId: dept.id,
          departmentName: dept.name,
          ...gated,
        },
        userIds: userSet,
        suppress: (): DepartmentDecisionMeasuresRow => ({
          departmentId: dept.id,
          departmentName: dept.name,
          suppressed: true,
          headcount: userSet.size,
          minimumGroupSize: minSize,
          message: smallGroupMessage(minSize),
          metrics: null,
        }),
      };
    });
    const fullSuppressedDirRows = applyComplementarySuppression(fullWorkspacePool, minSize, fullDirDeptEntries);
    const suppressedDeptIds = new Set<string>(
      fullSuppressedDirRows.filter((r) => r.suppressed).map((r) => r.departmentId),
    );

    // If narrowing filters are active, ALSO run complementary suppression over filtered-participant pools
    // and union suppressed department IDs so narrow filters cannot leak a 1..minSize-1 cohort.
    if (hasNarrowingFilter) {
      const nonDeptFilteredParticipants = new Set<string>();
      for (const d of nonDeptFilteredDecisions) {
        for (const uid of participantsOfDecision(d)) nonDeptFilteredParticipants.add(uid);
      }
      const filteredDeptEntries = allDeptList.map((dept) => {
        const userSet = deptFilteredPoolMap.get(dept.id) ?? new Set<string>();
        const deptDecisions = deptDecisionsMap.get(dept.id) ?? [];
        const metrics = computeMetricsForDecisions(deptDecisions, actionsByDecision, briefedDecisionIds, reviewsByDecision);
        const gated = gateCohort(userSet.size, minSize, metrics);
        return {
          row: {
            departmentId: dept.id,
            departmentName: dept.name,
            ...gated,
          },
          userIds: userSet,
          suppress: (): DepartmentDecisionMeasuresRow => ({
            departmentId: dept.id,
            departmentName: dept.name,
            suppressed: true,
            headcount: userSet.size,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
            metrics: null,
          }),
        };
      });
      const filteredSuppressedRows = applyComplementarySuppression(
        nonDeptFilteredParticipants,
        minSize,
        filteredDeptEntries,
      );
      for (const row of filteredSuppressedRows) {
        if (row.suppressed) suppressedDeptIds.add(row.departmentId);
      }
    }

    // Step 2: Evaluate `overall` AFTER `fullWorkspacePool` and full-hierarchy complementary suppression are finalized!
    const baseScopePool = input.departmentId
      ? (deptDirPoolMap.get(input.departmentId) ?? new Set<string>())
      : fullWorkspacePool;

    const filteredParticipantIds = new Set<string>();
    for (const d of filteredDecisions) {
      for (const uid of participantsOfDecision(d)) filteredParticipantIds.add(uid);
    }

    const effectiveOverallPool = hasNarrowingFilter
      ? (baseScopePool.size > 0 && filteredParticipantIds.size > baseScopePool.size
          ? baseScopePool
          : filteredParticipantIds)
      : baseScopePool;

    const narrowFilterRemainder = hasNarrowingFilter
      ? Math.max(0, baseScopePool.size - effectiveOverallPool.size)
      : 0;
    const violatesNarrowRemainder =
      hasNarrowingFilter && baseScopePool.size >= minSize && narrowFilterRemainder > 0 && narrowFilterRemainder < minSize;
    const departmentIsComplementarilySuppressed = Boolean(
      input.departmentId && suppressedDeptIds.has(input.departmentId),
    );

    const overallMetrics = computeMetricsForDecisions(filteredDecisions, actionsByDecision, briefedDecisionIds, reviewsByDecision);
    const overall: GatedDecisionCohortRow =
      departmentIsComplementarilySuppressed || violatesNarrowRemainder
        ? {
            suppressed: true,
            headcount: effectiveOverallPool.size,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
            metrics: null,
          }
        : gateCohort(effectiveOverallPool.size, minSize, overallMetrics);

    // Step 3: Build returned `byDepartment` preserving full-workspace & narrow-filter complementary suppression.
    const byDepartment: DepartmentDecisionMeasuresRow[] = fullSuppressedDirRows
      .filter((row) => !input.departmentId || matchingDeptIds.has(row.departmentId))
      .map((row) => {
        const effHeadcount = (hasNarrowingFilter ? deptFilteredPoolMap : deptDirPoolMap).get(row.departmentId)?.size ?? row.headcount;
        if (overall.suppressed || suppressedDeptIds.has(row.departmentId) || effHeadcount < minSize) {
          return {
            departmentId: row.departmentId,
            departmentName: row.departmentName,
            suppressed: true,
            headcount: effHeadcount,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
            metrics: null,
          };
        }
        return row;
      });

    // Step 4: Decision-type breakdown with full S.1 minimum group size + complementary suppression!
    const byTypeGroups = new Map<string, StoredDecision[]>();
    for (const d of filteredDecisions) {
      const key = d.typeId ? (typeLookup.get(d.typeId) ?? d.typeId) : "untyped";
      const list = byTypeGroups.get(key) ?? [];
      list.push(d);
      byTypeGroups.set(key, list);
    }
    const typeEntries = [...byTypeGroups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([typeKey, groupDecisions]) => {
        const cohortUsers = new Set<string>();
        for (const d of groupDecisions) {
          for (const uid of participantsOfDecision(d)) cohortUsers.add(uid);
        }
        const typeName = typeKey === "untyped" ? "Untyped" : (typeNameMap.get(typeKey) ?? typeKey);
        const metrics = computeMetricsForDecisions(groupDecisions, actionsByDecision, briefedDecisionIds, reviewsByDecision);
        const gated = overall.suppressed
          ? {
              suppressed: true as const,
              headcount: cohortUsers.size,
              minimumGroupSize: minSize,
              message: smallGroupMessage(minSize),
              metrics: null,
            }
          : gateCohort(cohortUsers.size, minSize, metrics);
        return {
          row: {
            decisionTypeId: typeKey,
            decisionTypeName: typeName,
            ...gated,
          } satisfies DecisionTypeMeasuresRow,
          userIds: cohortUsers,
          suppress: (): DecisionTypeMeasuresRow => ({
            decisionTypeId: typeKey,
            decisionTypeName: typeName,
            suppressed: true,
            headcount: cohortUsers.size,
            minimumGroupSize: minSize,
            message: smallGroupMessage(minSize),
            metrics: null,
          }),
        };
      });
    const byDecisionType = overall.suppressed
      ? typeEntries.map((entry) => entry.suppress())
      : applyComplementarySuppression(effectiveOverallPool, minSize, typeEntries);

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

  function isEvidenceItemWithdrawnOrRejected(ev: StoredDecisionEvidence): boolean {
    if (ev.assertion === "rejected") return true;
    if (ev.metadata?.withdrawn === true) return true;
    if (ev.validTo !== null && ev.validTo !== undefined) return true;
    return false;
  }

  /**
   * Detects whether an evidence item's root origin or any ancestor in `wasDerivedFrom`
   * was withdrawn or rejected (either on the ancestor row itself or on a non-superseded
   * successor version derived directly from it during withdrawal/rejection).
   */
  function buildRootInvalidationSet(allItems: readonly StoredDecisionEvidence[]): Set<string> {
    const byId = new Map(allItems.map((item) => [item.id, item]));
    const invalidatedIds = new Set<string>();
    for (const ev of allItems) {
      if (isEvidenceItemWithdrawnOrRejected(ev)) {
        invalidatedIds.add(ev.id);
        // If a withdrawal/rejection version superseded an earlier row via `wasDerivedFrom`,
        // mark that superseded ancestor as invalidated too!
        if (ev.metadata?.withdrawn === true || ev.assertion === "rejected" || ev.validTo !== null) {
          for (const parentId of ev.provenance.wasDerivedFrom) {
            const parent = byId.get(parentId);
            if (parent && parent.supersededAt !== null) {
              invalidatedIds.add(parentId);
            }
          }
        }
      }
    }
    const memo = new Map<string, boolean>();
    const hasInvalidAncestor = (id: string, visiting = new Set<string>()): boolean => {
      const cached = memo.get(id);
      if (cached !== undefined) return cached;
      if (invalidatedIds.has(id)) {
        memo.set(id, true);
        return true;
      }
      if (visiting.has(id)) return false;
      visiting.add(id);
      const item = byId.get(id);
      if (!item) {
        memo.set(id, false);
        return false;
      }
      for (const parentId of item.provenance.wasDerivedFrom) {
        if (hasInvalidAncestor(parentId, visiting)) {
          memo.set(id, true);
          return true;
        }
      }
      memo.set(id, false);
      return false;
    };
    const result = new Set<string>();
    for (const ev of allItems) {
      if (hasInvalidAncestor(ev.id)) result.add(ev.id);
    }
    return result;
  }

  async function classifyDecisionAudience(
    workspaceId: string,
    decision: StoredDecision,
    typeDefaultSensitivityLabelId: string | null | undefined,
    materials: readonly { sourceResourceType?: string; sourceResourceId?: string; pinned?: { resource: { type: string; id: string } } }[],
    evidenceRows: readonly StoredDecisionEvidence[],
  ): Promise<"org_wide" | "restricted"> {
    if (decision.sensitivityLabelId && decision.sensitivityLabelId.trim().length > 0) return "restricted";
    if (typeDefaultSensitivityLabelId && typeDefaultSensitivityLabelId.trim().length > 0) return "restricted";
    const f = decision.fields ?? {};
    if (f.confidential === true || f.restricted === true) return "restricted";
    const explicitAudience = typeof f.audience === "string" ? f.audience.trim().toLowerCase() : undefined;
    if (explicitAudience && explicitAudience !== "org_wide" && explicitAudience !== "organization") {
      return "restricted";
    }

    // Check BP30 sensitivity labels on all cited Drive/Office files in materials AND evidence (fail closed!).
    const driveFileIds = new Set<string>();
    for (const m of materials) {
      const st = m.sourceResourceType === "file" ? "drive.file" : m.sourceResourceType;
      if (st === "drive.file" && m.sourceResourceId) driveFileIds.add(m.sourceResourceId);
      const pt = m.pinned?.resource.type === "file" ? "drive.file" : m.pinned?.resource.type;
      if (pt === "drive.file" && m.pinned?.resource.id) driveFileIds.add(m.pinned.resource.id);
    }
    for (const ev of evidenceRows) {
      const et = ev.anchor?.resource.type === "file" ? "drive.file" : ev.anchor?.resource.type;
      if (et === "drive.file" && ev.anchor?.resource.id) driveFileIds.add(ev.anchor.resource.id);
    }
    if (driveFileIds.size > 0) {
      const gov = options.learningGovernance?.();
      if (gov) {
        for (const fileId of driveFileIds) {
          try {
            const labels = await gov.fileSensitivityLabels(workspaceId, fileId);
            if (labels.some((lbl) => lbl.restricted)) {
              return "restricted";
            }
          } catch {
            // Fail closed when sensitivity labels cannot be verified!
            return "restricted";
          }
        }
      }
    }
    return "org_wide";
  }

  const traceExportPort: DecisionTraceExportPort = {
    async listTracesForDataset(context, filter = {}): Promise<DecisionTraceExportRecord[]> {
      const targetLimit = Math.min(1000, Math.max(1, filter.limit ?? 500));
      const types = await governanceRepository.listTypes(context.workspace);
      const typeByIdOrSlug = new Map<string, { id: string; slug: string; name: string; defaultSensitivityLabelId: string | null }>();
      for (const t of types) {
        const meta = { id: t.id, slug: t.slug, name: t.name, defaultSensitivityLabelId: t.defaultSensitivityLabelId };
        typeByIdOrSlug.set(t.id, meta);
        typeByIdOrSlug.set(t.slug, meta);
      }

      // Normalize requested decisionTypeIds by both id and slug (Finding 11).
      let normalizedTypeFilter: Set<string> | undefined;
      if (filter.decisionTypeIds?.length) {
        normalizedTypeFilter = new Set<string>();
        for (const raw of filter.decisionTypeIds) {
          normalizedTypeFilter.add(raw);
          const resolved = typeByIdOrSlug.get(raw);
          if (resolved) {
            normalizedTypeFilter.add(resolved.id);
            normalizedTypeFilter.add(resolved.slug);
          }
        }
      }
      const deptFilter = filter.departmentIds?.length ? new Set(filter.departmentIds) : undefined;

      // Cursor-paginate and filter BEFORE applying `limit` (Finding 11).
      const matchedDecisions: StoredDecision[] = [];
      let beforeUpdatedAt: number | undefined;
      let beforeId: string | undefined;
      const pageSize = 250;
      const maxScanned = 5000;
      let scanned = 0;
      while (matchedDecisions.length < targetLimit && scanned < maxScanned) {
        const batch = await projectRecordsRepository.listDecisions(context.workspace, {
          ...(beforeUpdatedAt !== undefined ? { beforeUpdatedAt } : {}),
          ...(beforeId !== undefined ? { beforeId } : {}),
          limit: pageSize,
        });
        if (batch.length === 0) break;
        scanned += batch.length;
        for (const stored of batch) {
          if (filter.sinceMs !== undefined && stored.updatedAt < filter.sinceMs) continue;
          if (filter.untilMs !== undefined && stored.updatedAt > filter.untilMs) continue;
          if (normalizedTypeFilter) {
            const typeMeta = stored.typeId ? typeByIdOrSlug.get(stored.typeId) : undefined;
            const matchesType =
              (typeof stored.typeId === "string" && normalizedTypeFilter.has(stored.typeId))
              || (typeMeta !== undefined && (normalizedTypeFilter.has(typeMeta.id) || normalizedTypeFilter.has(typeMeta.slug)));
            if (!matchesType) continue;
          }
          if (deptFilter && (!stored.departmentId || !deptFilter.has(stored.departmentId))) continue;
          matchedDecisions.push(stored);
          if (matchedDecisions.length >= targetLimit) break;
        }
        if (batch.length < pageSize) break;
        const last = batch[batch.length - 1]!;
        beforeUpdatedAt = last.updatedAt;
        beforeId = last.id;
      }

      const traces: DecisionTraceExportRecord[] = [];
      for (const stored of matchedDecisions) {
        const [opts, versions, materials, actions, allEvidenceRows, rawLabels, reviews, underHold] = await Promise.all([
          projectRecordsRepository.listOptions(context.workspace, stored.id),
          projectRecordsRepository.listOptionVersions(context.workspace, stored.id),
          projectRecordsRepository.listMaterials(context.workspace, stored.id),
          projectRecordsRepository.listActions(context.workspace, stored.id),
          evidenceRepository
            ? evidenceRepository.listEvidence(context.workspace, stored.id, { includeSuperseded: true, limit: 1000 })
            : Promise.resolve([]),
          evidenceRepository
            ? evidenceRepository.listRecommendationLabels(context.workspace, stored.id)
            : Promise.resolve([]),
          governanceRepository.listReviews(context.workspace, { decisionId: stored.id, limit: 20 }),
          reviewService.isDecisionUnderActiveHold(context, stored),
        ]);

        const activeEvidence = allEvidenceRows.filter((ev) => ev.supersededAt === null);
        const rootMap = resolveEvidenceRootOrigins(allEvidenceRows);
        const rootInvalidated = buildRootInvalidationSet(allEvidenceRows);
        const evidence: DecisionTraceExportEvidenceEntry[] = activeEvidence.map((ev) => {
          const rootOriginId = rootMap.get(ev.id) ?? ev.id;
          return {
            item: materializeEvidenceItem(ev),
            rootOriginId,
            sameSourceGroupId: `same-source:${rootOriginId}`,
            isRestatement: rootOriginId !== ev.id,
            ...(rootInvalidated.has(ev.id) || rootInvalidated.has(rootOriginId)
              ? { rootWithdrawnOrRejected: true }
              : {}),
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

        // Collect COMPLETE contributor user IDs across all decision facets so opt-out & erasure never leak!
        const contributors = new Set<string>(participantsOfDecision(stored));
        if (stored.agentDecision?.delegatingUserId) contributors.add(stored.agentDecision.delegatingUserId);
        if (stored.agentDecision?.reviewerId) contributors.add(stored.agentDecision.reviewerId);
        for (const mat of materials) {
          if (mat.addedBy) contributors.add(mat.addedBy);
        }
        for (const act of actions) {
          if (act.linkedBy) contributors.add(act.linkedBy);
        }
        for (const rec of stored.recommendations) {
          if (rec.byKind === "person" && rec.by) contributors.add(rec.by);
          if (rec.onBehalfOf) contributors.add(rec.onBehalfOf);
        }
        for (const lbl of rawLabels) {
          if (lbl.byKind === "person" && lbl.byId) contributors.add(lbl.byId);
          if (lbl.onBehalfOf) contributors.add(lbl.onBehalfOf);
        }
        for (const rev of reviews) {
          if (rev.reviewedBy) contributors.add(rev.reviewedBy);
        }
        for (const ev of allEvidenceRows) {
          if (ev.authorKind === "person" && ev.authorId) contributors.add(ev.authorId);
          if (ev.confirmedBy) contributors.add(ev.confirmedBy);
          if (ev.provenance.wasGeneratedBy.actorId) contributors.add(ev.provenance.wasGeneratedBy.actorId);
        }

        const typeMeta = stored.typeId ? typeByIdOrSlug.get(stored.typeId) : undefined;
        const audience = await classifyDecisionAudience(
          context.workspace,
          stored,
          typeMeta?.defaultSensitivityLabelId,
          materials,
          allEvidenceRows,
        );

        traces.push({
          decision,
          ...(typeMeta ? { typeSlug: typeMeta.slug, typeName: typeMeta.name } : {}),
          audience,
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
