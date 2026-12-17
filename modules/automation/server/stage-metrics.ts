import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import {
  AUTOMATION_STAGE_CAPABILITIES,
  FAILURE_CLASSES,
  failureAttributionOwner,
  isFailureClass,
  isLlmOpsFailureClass,
  isStageTimeClass,
  OUTCOMES_STAGES_EVENTS,
  processStageTimingSchema,
  STAGE_TIME_CLASSES,
  type DepartmentStageSummary,
  type FailureAttributionOwner,
  type FailureClass,
  type FailureClassBreakdown,
  type ProcessStageSummary,
  type ProcessStageTimingRecord,
  type StageClassBreakdown,
  type StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AiopsSignalIngestionPort } from "@open-workspace/server-core/aiops";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  memoryCrossSystemOutcomes,
  type CrossSystemOutcomesRepository,
} from "@open-workspace/server-core/outcomes-stages";
import {
  applyComplementarySuppression,
  getMinimumGroupSize,
  smallGroupMessage,
  type MinimumGroupSizeService,
} from "@open-workspace/server-core/privacy";
import type { AutomationRepository } from "./repository.ts";

/*
 * Part Y.2 (BP77; XSY-BP-002, XSY-BP-AT-01, XSY-BP-AT-03):
 * Separated Stage Times & Failure Classes.
 *
 * - Classifies every step duration into the exact 6 `StageTimeClass` values:
 *   `model_processing`, `outside_call`, `waiting_for_person`, `waiting_for_approval`,
 *   `waiting_for_outside_system`, `queued`.
 * - Classifies every failure into the exact 6 `FailureClass` values:
 *   `model_output_invalid`, `outside_error`, `refused_by_policy`, `declined_by_person`,
 *   `expired_waiting`, `unknown`.
 * - Enforces strict attribution separation:
 *   - LLMOps counts ONLY `model_processing` / `model_output_invalid` against AI quality error rate.
 *   - `outside_error` routes/correlates into AIOps incidents ONLY for authorized ops/system callers,
 *     and `aiopsIncidentId` / `incidentIds` are revealed ONLY to callers holding AIOps incident access.
 *   - `waiting_for_person` and `waiting_for_approval` feed attention & decision lead-time breakdowns cleanly.
 * - Enforces full Part S.1 minimum group size + complementary + parent-minus-child suppression across
 *   org-wide, department-filtered, combined-filter, and department-grouped summaries.
 * - Enforces strict authorization: org-wide reads/writes require ops/admin privilege; decision-scoped
 *   reads/writes require live participant/editor access on that decision.
 * - Operates 100% unconditionally without any AI model configured (Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export const stageMetricsEvents: readonly EventDefinition[] = [
  {
    type: OUTCOMES_STAGES_EVENTS.stageRecorded,
    version: 1,
    resource: "automation.run",
    description: "A process or flow step duration was recorded with its separated Y.2 stage-time class, optional failure class, and clean LLMOps/AIOps attribution.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "correlationId", "stepKey", "stageTimeClass", "durationMs", "startedAt", "endedAt"],
      properties: {
        id: nonempty,
        correlationId: nonempty,
        decisionId: nonempty,
        flowRunId: nonempty,
        stepKey: nonempty,
        stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
        failureClass: { type: "string", enum: [...FAILURE_CLASSES] },
        attributionOwner: { type: "string", enum: ["llmops", "aiops", "policy", "human", "timeout", "unknown"] },
        durationMs: nonNegInt,
        startedAt: nonNegInt,
        endedAt: nonNegInt,
        connectionId: nonempty,
        modelUse: nonempty,
        taskId: nonempty,
        aiopsIncidentId: nonempty,
      },
    },
  },
];

export interface RecordStageInput {
  id?: string;
  correlationId: string;
  decisionId?: string;
  flowRunId?: string;
  stepKey: string;
  stageTimeClass: StageTimeClass;
  failureClass?: FailureClass;
  durationMs?: number;
  startedAt?: number | string;
  endedAt?: number | string;
  connectionId?: string;
  modelUse?: string;
  taskId?: string;
  processId?: string;
  departmentId?: string;
  errorMessage?: string;
  httpStatus?: number;
  metadata?: Record<string, unknown>;
}

export interface StageSummaryInput {
  correlationId?: string;
  decisionId?: string;
  flowRunId?: string;
  processId?: string;
  departmentId?: string;
  connectionId?: string;
  modelUse?: string;
  groupByDepartment?: boolean;
  sinceMs?: number;
  untilMs?: number;
}

export interface StageMetricsServiceOptions {
  repository?: CrossSystemOutcomesRepository;
  automationRepository?: AutomationRepository;
  events: Events;
  aiopsSignals?: () => AiopsSignalIngestionPort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  decisions?: () => ProjectRecordsPort | undefined;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  now?: () => number;
}

function parseTimestampMs(raw: number | string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return Math.max(0, Math.round(parsed));
  }
  throw new WorkspaceError("invalid_input", `Invalid timestamp value: ${String(raw)}`);
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot record or inspect organization stage metrics.");
  }
}

export function departmentSubtreeIds(
  departments: readonly { id: string; parentId: string | null }[],
  rootId: string,
): Set<string> {
  const result = new Set<string>([rootId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const dept of departments) {
      if (dept.parentId && result.has(dept.parentId) && !result.has(dept.id)) {
        result.add(dept.id);
        expanded = true;
      }
    }
  }
  return result;
}

/**
 * Evaluates full Part S.1 minimum group size + complementary + parent-minus-child suppression
 * across ALL organization departments (mirroring `modules/models/server/learning.ts:1722-1763`).
 */
export async function evaluateDepartmentPrivacy(
  memberships: Memberships | undefined,
  workspaceId: string,
  minGroupSize: number,
): Promise<{
  hasOrgMembers: boolean;
  orgPool: Set<string>;
  departments: { id: string; parentId: string | null; name: string; displayPath: string }[];
  usersByDept: Map<string, Set<string>>;
  suppressedDeptIds: Set<string>;
}> {
  if (!memberships) {
    return {
      hasOrgMembers: false,
      orgPool: new Set(),
      departments: [],
      usersByDept: new Map(),
      suppressedDeptIds: new Set(),
    };
  }

  const hasOrgMembers = Boolean(memberships.listMembersForReview || memberships.memberIds);
  const allMembers = memberships.listMembersForReview
    ? await memberships.listMembersForReview(workspaceId).catch(() => [])
    : [];
  const activeMembers = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
  const orgPool = new Set<string>(
    activeMembers.length > 0
      ? activeMembers.map((m) => m.userId)
      : ((await memberships.memberIds?.(workspaceId).catch(() => [])) ?? []),
  );

  const departments = memberships.listDepartments
    ? await memberships.listDepartments(workspaceId).catch(() => [])
    : [];
  const profiles = memberships.memberProfiles
    ? await memberships.memberProfiles(workspaceId).catch(() => new Map())
    : new Map();

  const usersByDept = new Map<string, Set<string>>();
  for (const dept of departments) {
    const deptUsers = new Set<string>();
    if (memberships.departmentMemberUserIds) {
      const ids = await memberships.departmentMemberUserIds(workspaceId, dept.id, true).catch(() => []);
      for (const uid of ids) {
        if (!hasOrgMembers || orgPool.size === 0 || orgPool.has(uid)) deptUsers.add(uid);
      }
    } else if (profiles.size > 0) {
      const subtree = departmentSubtreeIds(departments, dept.id);
      for (const [uid, profile] of profiles) {
        if (profile.primaryDepartmentId && subtree.has(profile.primaryDepartmentId)) {
          deptUsers.add(uid);
          orgPool.add(uid);
        }
      }
    }
    usersByDept.set(dept.id, deptUsers);
  }

  // Run org-level complementary suppression over ALL organization departments.
  type MaskRow = { departmentId: string; headcount: number; suppressed: boolean };
  const rawEntries = departments.map((dept) => {
    const userIds = usersByDept.get(dept.id) ?? new Set<string>();
    const suppressed = userIds.size < minGroupSize;
    return {
      row: { departmentId: dept.id, headcount: userIds.size, suppressed } as MaskRow,
      userIds,
      suppress: (): MaskRow => ({ departmentId: dept.id, headcount: 0, suppressed: true }),
    };
  });

  const evaluated = applyComplementarySuppression(orgPool, minGroupSize, rawEntries);
  const suppressedDeptIds = new Set(evaluated.filter((r) => r.suppressed).map((r) => r.departmentId));

  // Prevent parent-minus-child subtraction attacks:
  // If a parent department P is unsuppressed, the union of its visible child departments' users must NOT
  // leave a non-empty remainder `(P \ visibleChildren)` smaller than `minGroupSize`.
  const childrenByParent = new Map<string, { id: string; parentId: string | null }[]>();
  for (const dept of departments) {
    if (!dept.parentId) continue;
    const list = childrenByParent.get(dept.parentId) ?? [];
    list.push(dept);
    childrenByParent.set(dept.parentId, list);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const parent of departments) {
      if (suppressedDeptIds.has(parent.id)) continue;
      const children = childrenByParent.get(parent.id);
      if (!children || children.length === 0) continue;
      const parentUsers = usersByDept.get(parent.id) ?? new Set<string>();
      const visibleChildren = children.filter((c) => !suppressedDeptIds.has(c.id));
      if (visibleChildren.length === 0) continue;

      const visibleChildUsers = new Set<string>();
      for (const child of visibleChildren) {
        for (const uid of usersByDept.get(child.id) ?? []) visibleChildUsers.add(uid);
      }
      let remainder = 0;
      for (const uid of parentUsers) {
        if (!visibleChildUsers.has(uid)) remainder += 1;
      }
      if (remainder > 0 && remainder < minGroupSize) {
        // Suppress the smallest visible child of this parent so `parent - visibleChildren` cannot isolate the small group.
        visibleChildren.sort(
          (a, b) => (usersByDept.get(a.id)?.size ?? 0) - (usersByDept.get(b.id)?.size ?? 0) || a.id.localeCompare(b.id),
        );
        suppressedDeptIds.add(visibleChildren[0]!.id);
        changed = true;
      }
    }
  }

  return { hasOrgMembers, orgPool, departments, usersByDept, suppressedDeptIds };
}

function computeStageMetrics(workspaceId: string, rows: readonly ProcessStageTimingRecord[]): ProcessStageSummary {
  const stageMap = new Map<StageTimeClass, { count: number; totalDurationMs: number }>();
  for (const cls of STAGE_TIME_CLASSES) stageMap.set(cls, { count: 0, totalDurationMs: 0 });

  const failMap = new Map<FailureClass, number>();
  for (const fc of FAILURE_CLASSES) failMap.set(fc, 0);

  let totalDurationMs = 0;
  let failedStages = 0;
  let aiAttempts = 0;
  let aiAttributableFailures = 0;
  let excludedNonAiFailures = 0;
  let outsideErrorCount = 0;
  let waitingForPersonMs = 0;
  let waitingForApprovalMs = 0;
  const incidentIds = new Set<string>();

  for (const row of rows) {
    totalDurationMs += row.durationMs;
    const bucket = stageMap.get(row.stageTimeClass)!;
    bucket.count += 1;
    bucket.totalDurationMs += row.durationMs;

    if (row.stageTimeClass === "waiting_for_person") waitingForPersonMs += row.durationMs;
    if (row.stageTimeClass === "waiting_for_approval") waitingForApprovalMs += row.durationMs;

    // Count AI attempts strictly on `model_processing` stages or AI-attributable failure classes
    // (never dilute with non-AI waiting/outside stages that merely carry a `modelUse` tag).
    const isAiStep = row.stageTimeClass === "model_processing" || isLlmOpsFailureClass(row.failureClass);
    if (isAiStep) aiAttempts += 1;

    if (row.failureClass) {
      failedStages += 1;
      failMap.set(row.failureClass, (failMap.get(row.failureClass) ?? 0) + 1);
      if (isLlmOpsFailureClass(row.failureClass)) {
        aiAttributableFailures += 1;
      } else {
        excludedNonAiFailures += 1;
      }
      if (row.failureClass === "outside_error") {
        outsideErrorCount += 1;
      }
    }

    const incidentId = typeof row.metadata?.aiopsIncidentId === "string" ? row.metadata.aiopsIncidentId : undefined;
    if (incidentId) incidentIds.add(incidentId);
  }

  const stageTimeBreakdown: StageClassBreakdown[] = STAGE_TIME_CLASSES.map((cls) => {
    const entry = stageMap.get(cls)!;
    return {
      stageTimeClass: cls,
      count: entry.count,
      totalDurationMs: entry.totalDurationMs,
      avgDurationMs: entry.count > 0 ? Math.round(entry.totalDurationMs / entry.count) : 0,
      share: totalDurationMs > 0 ? Number((entry.totalDurationMs / totalDurationMs).toFixed(4)) : 0,
    };
  });

  const failureBreakdown: FailureClassBreakdown[] = FAILURE_CLASSES.map((fc) => ({
    failureClass: fc,
    count: failMap.get(fc) ?? 0,
    owner: failureAttributionOwner(fc),
  }));

  const totalHumanWaitingMs = waitingForPersonMs + waitingForApprovalMs;
  const aiErrorRate = aiAttempts > 0 ? Number((aiAttributableFailures / aiAttempts).toFixed(4)) : 0;

  return {
    workspaceId,
    totalStages: rows.length,
    succeededStages: rows.length - failedStages,
    failedStages,
    totalDurationMs,
    stageTimeBreakdown,
    failureBreakdown,
    llmOpsQuality: {
      aiAttempts,
      aiAttributableFailures,
      aiErrorRate,
      excludedNonAiFailures,
    },
    aiOpsRouting: {
      outsideErrorCount,
      incidentIds: [...incidentIds],
    },
    humanWaiting: {
      waitingForPersonMs,
      waitingForApprovalMs,
      totalHumanWaitingMs,
      waitingShare: totalDurationMs > 0 ? Number((totalHumanWaitingMs / totalDurationMs).toFixed(4)) : 0,
    },
  };
}

export function createStageMetricsService(options: StageMetricsServiceOptions) {
  const repository = options.repository ?? memoryCrossSystemOutcomes();
  const { automationRepository, events, aiopsSignals, adminPrivileges, decisions, minimumGroupSize, memberships } = options;
  const now = options.now ?? Date.now;

  async function hasOrgPrivilege(context: ExecutionContext, privileges: readonly string[]): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    const svc = adminPrivileges?.();
    if (svc) {
      if (await svc.isUnrestrictedAdmin(context)) return true;
      const scope = await svc.scopeForPrivileges(context, [...privileges]);
      return scope?.mode === "organization";
    }
    return administers(context.role) || context.scopes.includes("admin");
  }

  const canManageStages = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["automation.flows.manage", "automation.connections.manage"]);

  const canReadOrgStages = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["automation.flows.manage", "automation.connections.manage", "models.process.manage"]);

  const canTriggerAiopsSignal = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["admin.incidents.manage", "automation.connections.manage", "automation.flows.manage"]);

  const canViewAiopsIncidents = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["admin.incidents.manage", "ops.aiops.view"]);

  async function requireDecisionAccess(
    context: ExecutionContext,
    decisionId: string,
    mode: "read" | "edit",
  ): Promise<void> {
    const port = decisions?.();
    if (!port) {
      throw new WorkspaceError("forbidden", "Decision access verification is unavailable.");
    }
    const decision = await port.getDecision(context, decisionId);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision ${decisionId} was not found.`);
    }
    if (mode === "edit" && context.actor.kind !== "system") {
      const uid = context.actor.id;
      const canEdit = decision.ownerId === uid
        || decision.deciderIds.includes(uid)
        || decision.consultedIds.includes(uid);
      if (!canEdit) {
        throw new WorkspaceError("forbidden", "You do not have permission to record stage timings on this decision.");
      }
    }
  }

  async function assertCanUseConnection(context: ExecutionContext, connectionId: string | undefined): Promise<void> {
    if (!connectionId || !automationRepository || context.actor.kind === "system") return;
    const conn = await automationRepository.connection(context.workspace, connectionId).catch(() => undefined);
    if (!conn) return;
    if (conn.users.everyone) return;
    if (conn.users.people.includes(context.actor.id)) return;
    if (conn.users.groups.length > 0 && memberships?.groupsOf) {
      const userGroups = await memberships.groupsOf(context.workspace, context.actor.id).catch((): string[] => []);
      if (conn.users.groups.some((g) => userGroups.includes(g))) return;
    }
    throw new WorkspaceError("forbidden", `You are not permitted to record metrics for connection "${connectionId}".`);
  }

  async function recordStage(
    context: ExecutionContext,
    input: RecordStageInput,
  ): Promise<{
    stage: ProcessStageTimingRecord;
    attributionOwner?: FailureAttributionOwner;
    aiopsIncidentId?: string;
  }> {
    assertNonGuest(context);
    const correlationId = input.correlationId?.trim();
    const stepKey = input.stepKey?.trim();
    if (!correlationId) throw new WorkspaceError("invalid_input", "correlationId is required.");
    if (!stepKey) throw new WorkspaceError("invalid_input", "stepKey is required.");
    if (!isStageTimeClass(input.stageTimeClass)) {
      throw new WorkspaceError("invalid_input", `stageTimeClass must be one of: ${STAGE_TIME_CLASSES.join(", ")}.`);
    }
    if (input.failureClass !== undefined && !isFailureClass(input.failureClass)) {
      throw new WorkspaceError("invalid_input", `failureClass must be one of: ${FAILURE_CLASSES.join(", ")}.`);
    }

    const decisionId = input.decisionId?.trim() || undefined;
    const connectionId = input.connectionId?.trim() || undefined;
    const isOpsAdmin = await canManageStages(context);

    if (!isOpsAdmin) {
      if (!decisionId) {
        throw new WorkspaceError(
          "forbidden",
          "Recording workspace-wide stage timings requires administrator or automation management privileges.",
        );
      }
      await requireDecisionAccess(context, decisionId, "edit");
      await assertCanUseConnection(context, connectionId);
    }

    const currentMs = now();
    const endedAt = parseTimestampMs(input.endedAt, currentMs);
    let startedAt: number;
    let durationMs: number;
    if (input.durationMs !== undefined) {
      if (!Number.isFinite(input.durationMs) || input.durationMs < 0) {
        throw new WorkspaceError("invalid_input", "durationMs must be a non-negative integer.");
      }
      durationMs = Math.round(input.durationMs);
      startedAt = input.startedAt !== undefined
        ? parseTimestampMs(input.startedAt, Math.max(0, endedAt - durationMs))
        : Math.max(0, endedAt - durationMs);
    } else {
      startedAt = parseTimestampMs(input.startedAt, endedAt);
      durationMs = Math.max(0, endedAt - startedAt);
    }

    const recordId = input.id?.trim() || randomUUID();
    if (input.id?.trim()) {
      const existing = await repository.getStageTiming(context.workspace, recordId);
      if (existing) {
        throw new WorkspaceError("conflict", `Stage timing "${recordId}" already exists and cannot be overwritten.`);
      }
    }

    const attributionOwner = input.failureClass ? failureAttributionOwner(input.failureClass) : undefined;
    let aiopsIncidentId: string | undefined;

    // Clean Y.2 failure attribution routing: `outside_error` routes to AIOps incidents ONLY for
    // authorized ops/admin/system callers so unprivileged users cannot flood P1 operational incidents.
    if (input.failureClass === "outside_error" && (await canTriggerAiopsSignal(context))) {
      const ingestion = aiopsSignals?.();
      if (ingestion) {
        const connLabel = connectionId || stepKey;
        const statusPart = input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : "";
        try {
          const correlated = await ingestion.correlateSystemSignal(context.workspace, {
            kind: "outside_error",
            component: "outside.connection",
            title: `Outside system call failure on ${connLabel}${statusPart}`,
            summary: input.errorMessage?.trim()
              || `Process step "${stepKey}" (correlation ${correlationId}) encountered outside_error on ${connLabel}${statusPart}.`,
            severity: "p1",
            source: "automation",
            details: {
              correlationId,
              stepKey,
              ...(connectionId ? { connectionId } : {}),
              ...(decisionId ? { decisionId } : {}),
              ...(input.flowRunId ? { flowRunId: input.flowRunId } : {}),
              ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
              failureClass: input.failureClass,
            },
          });
          aiopsIncidentId = correlated?.incidentId;
        } catch {
          // Never fail recording stage telemetry if AIOps incident service is unavailable.
        }
      }
    }

    const metadata: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      ...(input.processId ? { processId: input.processId } : {}),
      ...(input.departmentId ? { departmentId: input.departmentId } : {}),
      ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      ...(aiopsIncidentId ? { aiopsIncidentId } : {}),
    };

    const record: ProcessStageTimingRecord = {
      id: recordId,
      workspaceId: context.workspace,
      correlationId,
      ...(decisionId ? { decisionId } : {}),
      ...(input.flowRunId?.trim() ? { flowRunId: input.flowRunId.trim() } : {}),
      stepKey,
      stageTimeClass: input.stageTimeClass,
      ...(input.failureClass ? { failureClass: input.failureClass } : {}),
      durationMs,
      startedAt,
      endedAt,
      ...(connectionId ? { connectionId } : {}),
      ...(input.modelUse?.trim() ? { modelUse: input.modelUse.trim() } : {}),
      ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };

    await repository.putStageTiming(record);

    const maySeeIncident = aiopsIncidentId !== undefined && (await canViewAiopsIncidents(context));

    await events.publish(context, OUTCOMES_STAGES_EVENTS.stageRecorded, {
      id: record.id,
      correlationId: record.correlationId,
      ...(record.decisionId ? { decisionId: record.decisionId } : {}),
      ...(record.flowRunId ? { flowRunId: record.flowRunId } : {}),
      stepKey: record.stepKey,
      stageTimeClass: record.stageTimeClass,
      ...(record.failureClass ? { failureClass: record.failureClass } : {}),
      ...(attributionOwner ? { attributionOwner } : {}),
      durationMs: record.durationMs,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      ...(record.connectionId ? { connectionId: record.connectionId } : {}),
      ...(record.modelUse ? { modelUse: record.modelUse } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(maySeeIncident ? { aiopsIncidentId } : {}),
    }, { subject: record.id });

    // Never expose internal `aiopsIncidentId` in stage metadata or response to callers lacking AIOps access.
    const safeStage: ProcessStageTimingRecord = !maySeeIncident && record.metadata?.aiopsIncidentId
      ? {
          ...record,
          metadata: Object.fromEntries(Object.entries(record.metadata).filter(([k]) => k !== "aiopsIncidentId")),
        }
      : record;

    return {
      stage: safeStage,
      ...(attributionOwner ? { attributionOwner } : {}),
      ...(maySeeIncident ? { aiopsIncidentId } : {}),
    };
  }

  async function summarizeStages(
    context: ExecutionContext,
    input: StageSummaryInput = {},
  ): Promise<ProcessStageSummary> {
    assertNonGuest(context);
    const decisionId = input.decisionId?.trim() || undefined;
    const departmentId = input.departmentId?.trim() || undefined;

    if (decisionId) {
      // Participant-only decision read access (no blanket admin bypass).
      await requireDecisionAccess(context, decisionId, "read");
    } else if (!(await canReadOrgStages(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Reading workspace-wide stage timing summaries requires administrator, automation, or process-operations privileges.",
      );
    }

    const mayViewIncidents = await canViewAiopsIncidents(context);
    const stripIncidents = (summary: ProcessStageSummary): ProcessStageSummary => {
      if (!mayViewIncidents) {
        summary.aiOpsRouting = { ...summary.aiOpsRouting, incidentIds: [] };
      }
      return summary;
    };

    const rawRows = await repository.listStageTimings(context.workspace, {
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(input.flowRunId ? { flowRunId: input.flowRunId } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.modelUse ? { modelUse: input.modelUse } : {}),
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
      limit: 5000,
    });

    let rows = rawRows;
    if (input.processId) {
      rows = rows.filter((r) => r.metadata?.processId === input.processId);
    }

    // Full Part S.1 minimum group size + complementary + parent-minus-child suppression
    // on all non-decision-scoped (org/department/process) summaries.
    if (!decisionId) {
      const minGroupSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const privacy = await evaluateDepartmentPrivacy(memberships, context.workspace, minGroupSize);

      const suppressedSummary = (headcount: number): ProcessStageSummary => stripIncidents({
        ...computeStageMetrics(context.workspace, []),
        suppressed: true,
        headcount,
        minimumGroupSize: minGroupSize,
        message: smallGroupMessage(minGroupSize),
      });

      // 1. Single-department query: check department existence, primary threshold, AND complementary/parent-minus-child suppression!
      if (departmentId) {
        if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, departmentId))) {
          throw new WorkspaceError("not_found", `Department "${departmentId}" does not exist or is archived.`);
        }
        const headcount = privacy.usersByDept.get(departmentId)?.size ?? 0;
        if (headcount < minGroupSize || privacy.suppressedDeptIds.has(departmentId)) {
          return suppressedSummary(headcount);
        }
        const subtree = privacy.departments.length > 0
          ? departmentSubtreeIds(privacy.departments, departmentId)
          : new Set([departmentId]);
        rows = rows.filter((r) => {
          const d = typeof r.metadata?.departmentId === "string" ? r.metadata.departmentId : undefined;
          return d !== undefined && subtree.has(d);
        });
      } else if (privacy.hasOrgMembers && privacy.orgPool.size < minGroupSize) {
        // 2. Top-level org-wide suppression when active org headcount < minimumGroupSize!
        return suppressedSummary(privacy.orgPool.size);
      }

      // 3. Combined-filter cohort suppression:
      //    If combined filters (processId, modelUse, sinceMs..untilMs, correlationId, flowRunId, etc.) narrow
      //    matching rows exclusively to suppressed department(s) or fewer than `minGroupSize` represented people,
      //    suppress the aggregate so differential filters cannot reconstruct small departments or individuals!
      if (rows.length > 0 && privacy.departments.length > 0) {
        const representedDepts = new Set<string>();
        let allHaveDept = true;
        const representedActors = new Set<string>();
        let allHaveActor = true;

        for (const r of rows) {
          const d = typeof r.metadata?.departmentId === "string" ? r.metadata.departmentId : undefined;
          if (d) representedDepts.add(d);
          else allHaveDept = false;
          const a = typeof r.metadata?.actorId === "string" ? r.metadata.actorId : undefined;
          if (a) representedActors.add(a);
          else allHaveActor = false;
        }

        if (allHaveActor && representedActors.size > 0 && representedActors.size < minGroupSize) {
          return suppressedSummary(representedActors.size);
        }
        if (allHaveDept && representedDepts.size > 0) {
          const unionUsers = new Set<string>();
          for (const d of representedDepts) {
            for (const uid of privacy.usersByDept.get(d) ?? []) unionUsers.add(uid);
          }
          let remainder = 0;
          for (const uid of privacy.orgPool) {
            if (!unionUsers.has(uid)) remainder += 1;
          }
          // Suppress when the matched department union is directly below `minGroupSize`, OR when subtracting
          // it from the org pool would isolate a non-empty remainder smaller than `minGroupSize`!
          if (unionUsers.size < minGroupSize || (remainder > 0 && remainder < minGroupSize)) {
            return suppressedSummary(unionUsers.size);
          }
        }
      }

      const summary = computeStageMetrics(context.workspace, rows);
      summary.minimumGroupSize = minGroupSize;
      if (departmentId) {
        summary.headcount = privacy.usersByDept.get(departmentId)?.size ?? 0;
      } else if (privacy.hasOrgMembers) {
        summary.headcount = privacy.orgPool.size;
      }

      if (input.groupByDepartment) {
        const deptNameById = new Map(privacy.departments.map((d) => [d.id, d.displayPath || d.name]));
        const rowsByDept = new Map<string, ProcessStageTimingRecord[]>();
        for (const row of rows) {
          const d = typeof row.metadata?.departmentId === "string" ? row.metadata.departmentId : undefined;
          if (!d) continue;
          const list = rowsByDept.get(d) ?? [];
          list.push(row);
          rowsByDept.set(d, list);
        }

        // Include ALL organization departments (plus any ad-hoc departmentId appearing on rows)
        // so complementary suppression reflects the true full org department partition.
        const allDeptIds = new Set<string>(privacy.departments.map((d) => d.id));
        for (const d of rowsByDept.keys()) allDeptIds.add(d);

        const byDepartment: DepartmentStageSummary[] = [];
        for (const d of allDeptIds) {
          const subtree = privacy.departments.length > 0
            ? departmentSubtreeIds(privacy.departments, d)
            : new Set([d]);
          const deptRows: ProcessStageTimingRecord[] = [];
          for (const subId of subtree) {
            const subRows = rowsByDept.get(subId);
            if (subRows) deptRows.push(...subRows);
          }

          const userSet = privacy.usersByDept.get(d) ?? new Set<string>();
          const headcount = userSet.size;
          const deptName = deptNameById.get(d);
          const isSuppressed = headcount < minGroupSize || privacy.suppressedDeptIds.has(d);

          if (isSuppressed) {
            byDepartment.push({
              departmentId: d,
              ...(deptName ? { departmentName: deptName } : {}),
              suppressed: true,
              headcount,
              minimumGroupSize: minGroupSize,
              message: smallGroupMessage(minGroupSize),
              totalStages: null,
              totalDurationMs: null,
              aiErrorRate: null,
              humanWaitingMs: null,
            });
          } else {
            const m = computeStageMetrics(context.workspace, deptRows);
            byDepartment.push({
              departmentId: d,
              ...(deptName ? { departmentName: deptName } : {}),
              suppressed: false,
              headcount,
              minimumGroupSize: minGroupSize,
              totalStages: m.totalStages,
              totalDurationMs: m.totalDurationMs,
              aiErrorRate: m.llmOpsQuality.aiErrorRate,
              humanWaitingMs: m.humanWaiting.totalHumanWaitingMs,
            });
          }
        }
        summary.byDepartment = byDepartment;
      }

      return stripIncidents(summary);
    }

    return stripIncidents(computeStageMetrics(context.workspace, rows));
  }

  const stageSummarySchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [
      "workspaceId",
      "totalStages",
      "succeededStages",
      "failedStages",
      "totalDurationMs",
      "stageTimeBreakdown",
      "failureBreakdown",
      "llmOpsQuality",
      "aiOpsRouting",
      "humanWaiting",
    ],
    properties: {
      workspaceId: nonempty,
      totalStages: nonNegInt,
      succeededStages: nonNegInt,
      failedStages: nonNegInt,
      totalDurationMs: nonNegInt,
      stageTimeBreakdown: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["stageTimeClass", "count", "totalDurationMs", "avgDurationMs", "share"],
          properties: {
            stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
            count: nonNegInt,
            totalDurationMs: nonNegInt,
            avgDurationMs: nonNegInt,
            share: { type: "number", minimum: 0, maximum: 1 },
          },
        },
      },
      failureBreakdown: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["failureClass", "count", "owner"],
          properties: {
            failureClass: { type: "string", enum: [...FAILURE_CLASSES] },
            count: nonNegInt,
            owner: { type: "string", enum: ["llmops", "aiops", "policy", "human", "timeout", "unknown"] },
          },
        },
      },
      llmOpsQuality: {
        type: "object",
        additionalProperties: false,
        required: ["aiAttempts", "aiAttributableFailures", "aiErrorRate", "excludedNonAiFailures"],
        properties: {
          aiAttempts: nonNegInt,
          aiAttributableFailures: nonNegInt,
          aiErrorRate: { type: "number", minimum: 0, maximum: 1 },
          excludedNonAiFailures: nonNegInt,
        },
      },
      aiOpsRouting: {
        type: "object",
        additionalProperties: false,
        required: ["outsideErrorCount", "incidentIds"],
        properties: {
          outsideErrorCount: nonNegInt,
          incidentIds: { type: "array", items: nonempty },
        },
      },
      humanWaiting: {
        type: "object",
        additionalProperties: false,
        required: ["waitingForPersonMs", "waitingForApprovalMs", "totalHumanWaitingMs", "waitingShare"],
        properties: {
          waitingForPersonMs: nonNegInt,
          waitingForApprovalMs: nonNegInt,
          totalHumanWaitingMs: nonNegInt,
          waitingShare: { type: "number", minimum: 0, maximum: 1 },
        },
      },
      suppressed: { type: "boolean" },
      headcount: nonNegInt,
      minimumGroupSize: nonNegInt,
      message: { type: "string" },
      byDepartment: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["departmentId", "suppressed", "headcount", "minimumGroupSize", "totalStages", "totalDurationMs", "aiErrorRate", "humanWaitingMs"],
          properties: {
            departmentId: nonempty,
            departmentName: { type: "string" },
            suppressed: { type: "boolean" },
            headcount: nonNegInt,
            minimumGroupSize: nonNegInt,
            message: { type: "string" },
            totalStages: { type: ["integer", "null"] },
            totalDurationMs: { type: ["integer", "null"] },
            aiErrorRate: { type: ["number", "null"] },
            humanWaitingMs: { type: ["integer", "null"] },
          },
        },
      },
    },
  };

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: (context) =>
      context.role === "guest"
        ? { state: "unsupported", reason: "Guests cannot access organization stage timing metrics." }
        : { state: "ready" },
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    define<RecordStageInput>({
      id: AUTOMATION_STAGE_CAPABILITIES.record,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: false,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.run" }],
      description: "Records a process, flow, or decision step timing classified into one of the 6 Y.2 stage-time classes and optional 6 failure classes, routing outside_error signals to AIOps incidents for authorized callers without inflating LLMOps AI error rates, and publishes automation.stage.recorded.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["correlationId", "stepKey", "stageTimeClass"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200 },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Cross-system correlation ID linking the step to its trace, process, or decision." },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          flowRunId: { type: "string", minLength: 1, maxLength: 200 },
          stepKey: { type: "string", minLength: 1, maxLength: 200 },
          stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES], description: "Exact Y.2 stage time class: model_processing, outside_call, waiting_for_person, waiting_for_approval, waiting_for_outside_system, or queued." },
          failureClass: { type: "string", enum: [...FAILURE_CLASSES], description: "Optional Y.2 failure class when the step failed: model_output_invalid, outside_error, refused_by_policy, declined_by_person, expired_waiting, or unknown." },
          durationMs: { type: "integer", minimum: 0, description: "Duration of the stage in milliseconds." },
          startedAt: { type: ["integer", "string"], description: "Epoch ms or ISO-8601 start timestamp." },
          endedAt: { type: ["integer", "string"], description: "Epoch ms or ISO-8601 end timestamp." },
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          modelUse: { type: "string", minLength: 1, maxLength: 200 },
          taskId: { type: "string", minLength: 1, maxLength: 200 },
          processId: { type: "string", minLength: 1, maxLength: 200 },
          departmentId: { type: "string", minLength: 1, maxLength: 200 },
          errorMessage: { type: "string", maxLength: 1000 },
          httpStatus: { type: "integer", minimum: 100, maximum: 599 },
          metadata: freeObj,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["stage"],
        properties: {
          stage: processStageTimingSchema,
          attributionOwner: { type: "string", enum: ["llmops", "aiops", "policy", "human", "timeout", "unknown"] },
          aiopsIncidentId: nonempty,
        },
      },
    }, (input, context) => recordStage(context, input)),

    define<StageSummaryInput>({
      id: AUTOMATION_STAGE_CAPABILITIES.summary,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.run" }],
      description: "Returns separated Y.2 stage-time and failure-class breakdowns per correlation, decision, flow run, process, or department (enforcing Part S.1 minimum group size and complementary suppression), with LLMOps error rate strictly counting only model_processing / model_output_invalid.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          flowRunId: { type: "string", minLength: 1, maxLength: 200 },
          processId: { type: "string", minLength: 1, maxLength: 200 },
          departmentId: { type: "string", minLength: 1, maxLength: 200 },
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          modelUse: { type: "string", minLength: 1, maxLength: 200 },
          groupByDepartment: { type: "boolean", description: "When true, includes per-department aggregate summaries enforcing S.1 minimum group size suppression." },
          sinceMs: nonNegInt,
          untilMs: nonNegInt,
        },
      },
      output: stageSummarySchema,
    }, (input, context) => summarizeStages(context, input)),
  ];

  return {
    recordStage,
    summarizeStages,
    capabilities,
  };
}
