import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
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
import type { AiopsSignalIngestionPort } from "@open-workspace/server-core/aiops";
import type { Capability } from "@open-workspace/server-core/capabilities";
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
 *   - LLMOps counts ONLY `model_output_invalid` against AI quality error rate.
 *   - `outside_error` routes/correlates immediately into AIOps incidents (`AIOPS_SIGNAL_INGESTION_PORT`).
 *   - `waiting_for_person` and `waiting_for_approval` feed attention & decision lead-time breakdowns cleanly.
 * - Enforces Part S.1 minimum group size suppression whenever grouped or filtered by department.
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
  events: Events;
  aiopsSignals?: () => AiopsSignalIngestionPort | undefined;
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

function departmentSubtreeIds(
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

    const isAiStep = row.stageTimeClass === "model_processing"
      || Boolean(row.modelUse)
      || isLlmOpsFailureClass(row.failureClass);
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
  const { events, aiopsSignals, minimumGroupSize, memberships } = options;
  const now = options.now ?? Date.now;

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

    const attributionOwner = input.failureClass ? failureAttributionOwner(input.failureClass) : undefined;
    let aiopsIncidentId: string | undefined;

    // Clean Y.2 failure attribution routing: `outside_error` routes to AIOps incidents seam, never LLMOps!
    if (input.failureClass === "outside_error") {
      const ingestion = aiopsSignals?.();
      if (ingestion) {
        const connLabel = input.connectionId?.trim() || stepKey;
        const statusPart = input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : "";
        try {
          const correlated = await ingestion.correlateSystemSignal(context.workspace, {
            kind: "outside_error",
            component: "outside.connection",
            title: `Outside connection error on ${connLabel}${statusPart}`,
            summary: input.errorMessage?.trim()
              || `Outside call step "${stepKey}" failed with outside_error${statusPart} (correlation ${correlationId}).`,
            source: "automation.stages",
            severity: "p1",
            correlationKey: input.connectionId?.trim()
              ? `outside.connection:${input.connectionId.trim()}`
              : `outside.connection:${stepKey}`,
            occurredAt: endedAt,
            details: {
              correlationId,
              stepKey,
              stageTimeClass: input.stageTimeClass,
              failureClass: input.failureClass,
              ...(input.connectionId ? { connectionId: input.connectionId } : {}),
              ...(input.decisionId ? { decisionId: input.decisionId } : {}),
              ...(input.flowRunId ? { flowRunId: input.flowRunId } : {}),
              ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
            },
          });
          aiopsIncidentId = correlated.incidentId;
        } catch {
          // AIOps correlation is best-effort when AIOps is not configured; never lose stage timing persistence.
        }
      }
    }

    const metadata: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      ...(input.processId?.trim() ? { processId: input.processId.trim() } : {}),
      ...(input.departmentId?.trim() ? { departmentId: input.departmentId.trim() } : {}),
      ...(input.errorMessage?.trim() ? { errorMessage: input.errorMessage.trim().slice(0, 1000) } : {}),
      ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      ...(aiopsIncidentId ? { aiopsIncidentId } : {}),
      ...(context.actor.kind === "person" ? { actorId: context.actor.id } : {}),
    };

    const record: ProcessStageTimingRecord = {
      id: input.id?.trim() || randomUUID(),
      workspaceId: context.workspace,
      correlationId,
      ...(input.decisionId?.trim() ? { decisionId: input.decisionId.trim() } : {}),
      ...(input.flowRunId?.trim() ? { flowRunId: input.flowRunId.trim() } : {}),
      stepKey,
      stageTimeClass: input.stageTimeClass,
      ...(input.failureClass ? { failureClass: input.failureClass } : {}),
      durationMs,
      startedAt,
      endedAt,
      ...(input.connectionId?.trim() ? { connectionId: input.connectionId.trim() } : {}),
      ...(input.modelUse?.trim() ? { modelUse: input.modelUse.trim() } : {}),
      ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };

    await repository.putStageTiming(record);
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
      ...(aiopsIncidentId ? { aiopsIncidentId } : {}),
    }, { subject: record.id });

    return {
      stage: record,
      ...(attributionOwner ? { attributionOwner } : {}),
      ...(aiopsIncidentId ? { aiopsIncidentId } : {}),
    };
  }

  async function computeDepartmentUsers(
    workspaceId: string,
    rows: readonly ProcessStageTimingRecord[],
  ): Promise<{
    departments: { id: string; parentId: string | null; name: string; displayPath: string }[];
    orgPool: Set<string>;
    usersByDept: Map<string, Set<string>>;
  }> {
    const [departments, profiles, memberIds] = await Promise.all([
      memberships?.listDepartments ? memberships.listDepartments(workspaceId).catch(() => []) : Promise.resolve([]),
      memberships?.memberProfiles ? memberships.memberProfiles(workspaceId).catch(() => new Map()) : Promise.resolve(new Map()),
      memberships?.memberIds ? memberships.memberIds(workspaceId).catch(() => []) : Promise.resolve([]),
    ]);

    const orgPool = new Set<string>(memberIds);
    const usersByDept = new Map<string, Set<string>>();

    for (const dept of departments) {
      const deptUsers = new Set<string>();
      if (memberships?.departmentMemberUserIds) {
        const ids = await memberships.departmentMemberUserIds(workspaceId, dept.id, true).catch(() => []);
        for (const uid of ids) {
          if (orgPool.size === 0 || orgPool.has(uid)) deptUsers.add(uid);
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

    for (const row of rows) {
      const deptId = typeof row.metadata?.departmentId === "string" ? row.metadata.departmentId : undefined;
      const actorId = typeof row.metadata?.actorId === "string" ? row.metadata.actorId : undefined;
      if (actorId) orgPool.add(actorId);
      if (!deptId) continue;
      if (!usersByDept.has(deptId)) usersByDept.set(deptId, new Set());
      if (actorId && !departments.some((d) => d.id === deptId)) {
        usersByDept.get(deptId)!.add(actorId);
      }
    }

    return { departments, orgPool, usersByDept };
  }

  async function summarizeStages(
    context: ExecutionContext,
    input: StageSummaryInput = {},
  ): Promise<ProcessStageSummary> {
    assertNonGuest(context);
    const rawRows = await repository.listStageTimings(context.workspace, {
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.decisionId ? { decisionId: input.decisionId } : {}),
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

    // S.1 minimum group size check when filtered by a single departmentId
    if (input.departmentId) {
      const minGroupSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const { departments, usersByDept } = await computeDepartmentUsers(context.workspace, rows);
      const subtree = departments.length > 0
        ? departmentSubtreeIds(departments, input.departmentId)
        : new Set([input.departmentId]);
      rows = rows.filter((r) => {
        const d = typeof r.metadata?.departmentId === "string" ? r.metadata.departmentId : undefined;
        return d !== undefined && subtree.has(d);
      });
      const headcount = usersByDept.get(input.departmentId)?.size ?? 0;
      if (headcount < minGroupSize) {
        const empty = computeStageMetrics(context.workspace, []);
        return {
          ...empty,
          suppressed: true,
          headcount,
          minimumGroupSize: minGroupSize,
          message: smallGroupMessage(minGroupSize),
        };
      }
    }

    const summary = computeStageMetrics(context.workspace, rows);

    if (input.groupByDepartment) {
      const minGroupSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const { departments, orgPool, usersByDept } = await computeDepartmentUsers(context.workspace, rows);
      const deptNameById = new Map(departments.map((d) => [d.id, d.displayPath || d.name]));
      const rowsByDept = new Map<string, ProcessStageTimingRecord[]>();
      for (const row of rows) {
        const deptId = typeof row.metadata?.departmentId === "string" ? row.metadata.departmentId : undefined;
        if (!deptId) continue;
        const list = rowsByDept.get(deptId) ?? [];
        list.push(row);
        rowsByDept.set(deptId, list);
      }

      const rawEntries = [...rowsByDept.entries()].map(([deptId, deptRows]) => {
        const userSet = usersByDept.get(deptId) ?? new Set<string>();
        const headcount = userSet.size;
        const deptName = deptNameById.get(deptId);
        const suppressed = headcount < minGroupSize;
        const m = computeStageMetrics(context.workspace, deptRows);
        const makeSuppressed = (): DepartmentStageSummary => ({
          departmentId: deptId,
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
        const row: DepartmentStageSummary = suppressed
          ? makeSuppressed()
          : {
              departmentId: deptId,
              ...(deptName ? { departmentName: deptName } : {}),
              suppressed: false,
              headcount,
              minimumGroupSize: minGroupSize,
              totalStages: m.totalStages,
              totalDurationMs: m.totalDurationMs,
              aiErrorRate: m.llmOpsQuality.aiErrorRate,
              humanWaitingMs: m.humanWaiting.totalHumanWaitingMs,
            };
        return {
          row,
          userIds: userSet,
          suppress: makeSuppressed,
        };
      });

      const byDepartment = applyComplementarySuppression(orgPool, minGroupSize, rawEntries);
      summary.minimumGroupSize = minGroupSize;
      summary.byDepartment = byDepartment;
    }

    return summary;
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
      description: "Records a process, flow, or decision step timing classified into one of the 6 Y.2 stage-time classes and optional 6 failure classes, routing outside_error signals to AIOps incidents without inflating LLMOps AI error rates, and publishes automation.stage.recorded.",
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
      description: "Returns separated Y.2 stage-time and failure-class breakdowns per correlation, decision, flow run, process, or department (enforcing Part S.1 minimum group size when department-grouped), with LLMOps error rate strictly counting only model_output_invalid.",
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
