import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import {
  AUTOMATION_OUTCOME_CAPABILITIES,
  classifyHttpResponseGrade,
  GRADED_OUTCOME_STATES,
  isConfirmedSuccessGrade,
  isExcludedFromLearningAndRates,
  isGradedOutcomeState,
  isInFlightGrade,
  OUTCOMES_STAGES_EVENTS,
  outsideGradedOutcomeSchema,
  type AttributedBusinessOutcomeLabel,
  type GradedOutcomeState,
  type GradedOutcomeSummary,
  type OutsideGradedOutcomeRecord,
} from "@open-workspace/core/outcomes-stages";
import { externalRecordSchema, type ExternalRecordReference } from "@open-workspace/core/resource";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  memoryCrossSystemOutcomes,
  type CrossSystemOutcomesRepository,
  type OutcomeLabelsPort,
} from "@open-workspace/server-core/outcomes-stages";
import { getMinimumGroupSize, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { AutomationRepository } from "./repository.ts";
import { departmentSubtreeIds, evaluateDepartmentPrivacy } from "./stage-metrics.ts";

/*
 * Part Y.3 (BP77; XSY-BP-003, XSY-BP-AT-02, XSY-BP-AT-07):
 * Graded Outcomes & Isolated `unknown`.
 *
 * - Supports declared `confirmationMethod` per connection operation
 *   (`http_2xx`, `webhook_receipt`, `poll_status`, `erp_business_event`, etc.).
 * - Tracks progression (`sent` -> `accepted` -> `stored` -> `completed_in_business_terms`, or `unknown`
 *   when confirmation never arrives / times out / cannot be verified) via append-only supersession.
 * - Strict authorization: org-wide writes/reads require admin/automation/process-ops privileges;
 *   decision-scoped writes/reads require live participant/editor access on that decision and connection permission.
 * - Strict `unknown` isolation:
 *   - Displayed separately (`unknownCount` / `unknownRate`).
 *   - NEVER counted as success and NEVER counted as failure in success/failure rates.
 *   - Strictly excluded from learning samples, feedback weights, and L.5 evaluation sets.
 * - When `completed_in_business_terms` is recorded, invokes `OUTCOME_LABELS_PORT` (`on-use`)
 *   to attribute the highest-weight N.6 business label back via `correlationId` (no-oping cleanly
 *   when no model is configured under Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export const gradedOutcomesEvents: readonly EventDefinition[] = [
  {
    type: OUTCOMES_STAGES_EVENTS.outcomeGraded,
    version: 1,
    resource: "automation.connection",
    description: "An outside system write progressed to a graded Y.3 outcome state (sent, accepted, stored, completed_in_business_terms, or isolated unknown).",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "correlationId", "connectionId", "operationId", "confirmationMethod", "gradedOutcome", "validFrom", "recordedAt", "excludedFromLearning"],
      properties: {
        id: nonempty,
        correlationId: nonempty,
        decisionId: nonempty,
        connectionId: nonempty,
        operationId: nonempty,
        confirmationMethod: nonempty,
        gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
        aiOutputId: nonempty,
        taskId: nonempty,
        validFrom: nonNegInt,
        recordedAt: nonNegInt,
        excludedFromLearning: { type: "boolean" },
        attributedAsHighestWeightLabel: { type: "boolean" },
      },
    },
  },
];

export interface RecordGradedOutcomeInput {
  id?: string;
  correlationId: string;
  decisionId?: string;
  connectionId: string;
  operationId: string;
  confirmationMethod?: string;
  gradedOutcome?: GradedOutcomeState;
  /** Optional HTTP status used to classify initial grade when `gradedOutcome` is omitted (e.g. 202 without receipt -> `accepted`). */
  httpStatus?: number;
  receipt?: Record<string, unknown>;
  externalRecord?: ExternalRecordReference;
  validFrom?: number | string;
  aiOutputId?: string;
  taskId?: string;
}

export interface ListGradedOutcomesInput {
  correlationId?: string;
  decisionId?: string;
  connectionId?: string;
  operationId?: string;
  gradedOutcome?: GradedOutcomeState;
  aiOutputId?: string;
  taskId?: string;
  includeSuperseded?: boolean;
  limit?: number;
}

export interface SummarizeGradedOutcomesInput {
  correlationId?: string;
  decisionId?: string;
  connectionId?: string;
  operationId?: string;
  processId?: string;
  departmentId?: string;
  sinceMs?: number;
  untilMs?: number;
}

export interface GradedOutcomesServiceOptions {
  repository?: CrossSystemOutcomesRepository;
  automationRepository?: AutomationRepository;
  events: Events;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  decisions?: () => ProjectRecordsPort | undefined;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  outcomeLabels?: () => OutcomeLabelsPort | undefined;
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
    throw new WorkspaceError("forbidden", "Guests cannot record or inspect outside graded outcomes.");
  }
}

function emptyOutcomeSummary(workspaceId: string): GradedOutcomeSummary {
  return {
    workspaceId,
    totalOutcomes: 0,
    byGrade: { sent: 0, accepted: 0, stored: 0, completed_in_business_terms: 0, unknown: 0 },
    succeededCount: 0,
    inFlightCount: 0,
    failedCount: 0,
    unknownCount: 0,
    unknownRate: 0,
    knownOutcomesCount: 0,
    successRate: null,
    businessCompletionRate: null,
    excludedFromLearningCount: 0,
  };
}

export function createGradedOutcomesService(options: GradedOutcomesServiceOptions) {
  const repository = options.repository ?? memoryCrossSystemOutcomes();
  const { automationRepository, events, adminPrivileges, decisions, minimumGroupSize, memberships, outcomeLabels } = options;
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

  const canManageOutcomes = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["automation.connections.manage", "automation.flows.manage"]);

  const canReadOrgOutcomes = (context: ExecutionContext) =>
    hasOrgPrivilege(context, ["automation.connections.manage", "automation.flows.manage", "models.process.manage"]);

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
        throw new WorkspaceError("forbidden", "You do not have permission to record outside outcomes on this decision.");
      }
    }
  }

  async function assertCanUseConnection(context: ExecutionContext, connectionId: string): Promise<void> {
    if (!automationRepository || context.actor.kind === "system") return;
    const conn = await automationRepository.connection(context.workspace, connectionId).catch(() => undefined);
    if (!conn) return;
    if (conn.users.everyone) return;
    if (conn.users.people.includes(context.actor.id)) return;
    if (conn.users.groups.length > 0 && memberships?.groupsOf) {
      const userGroups = await memberships.groupsOf(context.workspace, context.actor.id).catch((): string[] => []);
      if (conn.users.groups.some((g) => userGroups.includes(g))) return;
    }
    throw new WorkspaceError("forbidden", `You are not permitted to record outcomes for connection "${connectionId}".`);
  }

  async function resolveConfirmationMethod(
    workspaceId: string,
    connectionId: string,
    operationId: string,
    explicit?: string,
  ): Promise<string> {
    if (explicit?.trim()) return explicit.trim();
    if (automationRepository) {
      const connection = await automationRepository.connection(workspaceId, connectionId).catch(() => undefined);
      const operation = connection?.operations.find((op) => op.name === operationId);
      if (operation?.confirmationMethod?.trim()) return operation.confirmationMethod.trim();
    }
    return "http_2xx";
  }

  async function recordOutcome(
    context: ExecutionContext,
    input: RecordGradedOutcomeInput,
  ): Promise<{
    outcome: OutsideGradedOutcomeRecord;
    excludedFromLearning: boolean;
    labelAttribution?: { attributed: boolean; label?: AttributedBusinessOutcomeLabel; reason?: string };
  }> {
    assertNonGuest(context);
    const correlationId = input.correlationId?.trim();
    const connectionId = input.connectionId?.trim();
    const operationId = input.operationId?.trim();
    const decisionId = input.decisionId?.trim() || undefined;
    if (!correlationId) throw new WorkspaceError("invalid_input", "correlationId is required.");
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");
    if (!operationId) throw new WorkspaceError("invalid_input", "operationId is required.");

    const isOpsAdmin = await canManageOutcomes(context);
    if (!isOpsAdmin) {
      if (!decisionId) {
        throw new WorkspaceError(
          "forbidden",
          "Recording workspace-wide outside outcomes requires administrator or automation connection management privileges.",
        );
      }
      await requireDecisionAccess(context, decisionId, "edit");
      await assertCanUseConnection(context, connectionId);
    }

    const confirmationMethod = await resolveConfirmationMethod(
      context.workspace,
      connectionId,
      operationId,
      input.confirmationMethod,
    );

    let gradedOutcome: GradedOutcomeState;
    if (input.gradedOutcome !== undefined) {
      if (!isGradedOutcomeState(input.gradedOutcome)) {
        throw new WorkspaceError("invalid_input", `gradedOutcome must be one of: ${GRADED_OUTCOME_STATES.join(", ")}.`);
      }
      gradedOutcome = input.gradedOutcome;
    } else if (input.httpStatus !== undefined) {
      const hasReceipt = Boolean(input.receipt && Object.keys(input.receipt).length > 0);
      gradedOutcome = classifyHttpResponseGrade(input.httpStatus, confirmationMethod, hasReceipt);
    } else {
      throw new WorkspaceError("invalid_input", "Either gradedOutcome or httpStatus must be provided.");
    }

    const recordedAt = now();
    const validFrom = parseTimestampMs(input.validFrom, recordedAt);
    const recordId = input.id?.trim() || randomUUID();

    const record: OutsideGradedOutcomeRecord = {
      id: recordId,
      workspaceId: context.workspace,
      correlationId,
      ...(decisionId ? { decisionId } : {}),
      connectionId,
      operationId,
      confirmationMethod,
      gradedOutcome,
      ...(input.receipt ? { receipt: input.receipt } : {}),
      ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
      validFrom,
      recordedAt,
      ...(input.aiOutputId?.trim() ? { aiOutputId: input.aiOutputId.trim() } : {}),
      ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
    };

    await repository.atomically(async (store) => {
      if (input.id?.trim()) {
        const existing = await store.getGradedOutcome(context.workspace, recordId);
        if (existing) {
          throw new WorkspaceError("conflict", `Graded outcome "${recordId}" already exists and cannot be overwritten.`);
        }
      }
      if (!isOpsAdmin) {
        const activeOnKey = await store.listGradedOutcomes(context.workspace, {
          correlationId,
          connectionId,
          operationId,
          includeSuperseded: false,
          limit: 50,
        });
        const foreign = activeOnKey.find((row) => row.decisionId !== decisionId);
        if (foreign) {
          throw new WorkspaceError(
            "forbidden",
            "Cannot supersede an existing outside outcome belonging to another process or decision.",
          );
        }
      }
      await store.supersedeGradedOutcomes(
        context.workspace,
        { correlationId, connectionId, operationId },
        recordedAt,
      );
      await store.putGradedOutcome(record);
    });

    const excludedFromLearning = isExcludedFromLearningAndRates(gradedOutcome);
    let labelAttribution: { attributed: boolean; label?: AttributedBusinessOutcomeLabel; reason?: string } | undefined;

    // Y.9: ONLY `completed_in_business_terms` triggers highest-weight label attribution; `unknown` is strictly excluded!
    if (gradedOutcome === "completed_in_business_terms") {
      const labelsPort = outcomeLabels?.();
      if (labelsPort) {
        try {
          labelAttribution = await labelsPort.attributeBusinessOutcome(context, record);
        } catch {
          labelAttribution = { attributed: false, reason: "attribution_unavailable" };
        }
      }
    }

    await events.publish(context, OUTCOMES_STAGES_EVENTS.outcomeGraded, {
      id: record.id,
      correlationId: record.correlationId,
      ...(record.decisionId ? { decisionId: record.decisionId } : {}),
      connectionId: record.connectionId,
      operationId: record.operationId,
      confirmationMethod: record.confirmationMethod,
      gradedOutcome: record.gradedOutcome,
      ...(record.aiOutputId ? { aiOutputId: record.aiOutputId } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      validFrom: record.validFrom,
      recordedAt: record.recordedAt,
      excludedFromLearning,
      attributedAsHighestWeightLabel: Boolean(labelAttribution?.attributed),
    }, { subject: record.id });

    return {
      outcome: record,
      excludedFromLearning,
      ...(labelAttribution ? { labelAttribution } : {}),
    };
  }

  async function listOutcomes(
    context: ExecutionContext,
    input: ListGradedOutcomesInput = {},
  ): Promise<{ outcomes: OutsideGradedOutcomeRecord[] }> {
    assertNonGuest(context);
    const decisionId = input.decisionId?.trim() || undefined;
    if (decisionId) {
      await requireDecisionAccess(context, decisionId, "read");
    } else if (!(await canReadOrgOutcomes(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Listing workspace-wide outside outcomes requires administrator, automation, or process-operations privileges.",
      );
    }

    const outcomes = await repository.listGradedOutcomes(context.workspace, {
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
      ...(input.gradedOutcome ? { gradedOutcome: input.gradedOutcome } : {}),
      ...(input.aiOutputId ? { aiOutputId: input.aiOutputId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      includeSuperseded: input.includeSuperseded === true,
      limit: input.limit ?? 200,
    });
    return { outcomes };
  }

  async function summarizeOutcomes(
    context: ExecutionContext,
    input: SummarizeGradedOutcomesInput = {},
  ): Promise<GradedOutcomeSummary> {
    assertNonGuest(context);
    const decisionId = input.decisionId?.trim() || undefined;
    const processId = input.processId?.trim() || undefined;
    const departmentId = input.departmentId?.trim() || undefined;

    if (decisionId) {
      await requireDecisionAccess(context, decisionId, "read");
    } else if (!(await canReadOrgOutcomes(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Summarizing workspace-wide outside outcomes requires administrator, automation, or process-operations privileges.",
      );
    }

    // Enforce S.1 minimum group size & complementary suppression when scoped to a department without decisionId.
    let deptSubtree: Set<string> | undefined;
    if (!decisionId && (departmentId || processId)) {
      const minGroupSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const privacy = await evaluateDepartmentPrivacy(memberships, context.workspace, minGroupSize);
      if (departmentId) {
        if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, departmentId))) {
          throw new WorkspaceError("not_found", `Department "${departmentId}" does not exist or is archived.`);
        }
        const headcount = privacy.usersByDept.get(departmentId)?.size ?? 0;
        if (headcount < minGroupSize || privacy.suppressedDeptIds.has(departmentId)) {
          return emptyOutcomeSummary(context.workspace);
        }
        deptSubtree = privacy.departments.length > 0
          ? departmentSubtreeIds(privacy.departments, departmentId)
          : new Set([departmentId]);
      } else if (privacy.hasOrgMembers && privacy.orgPool.size < minGroupSize) {
        return emptyOutcomeSummary(context.workspace);
      }
    }

    let active = await repository.listGradedOutcomes(context.workspace, {
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
      includeSuperseded: false,
      limit: 5000,
    });

    // Finding #9: Scope graded outcomes strictly to the process & department's correlation/decision scope!
    if (processId || deptSubtree) {
      const matchingStages = await repository.listStageTimings(context.workspace, {
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
        limit: 5000,
      });
      const allowedCorrelations = new Set<string>();
      for (const st of matchingStages) {
        if (processId && st.metadata?.processId !== processId) continue;
        if (deptSubtree) {
          const stDept = typeof st.metadata?.departmentId === "string" ? st.metadata.departmentId : undefined;
          if (!stDept || !deptSubtree.has(stDept)) continue;
        }
        allowedCorrelations.add(st.correlationId);
      }
      active = active.filter((item) => allowedCorrelations.has(item.correlationId));
    }

    const byGrade: Record<GradedOutcomeState, number> = {
      sent: 0,
      accepted: 0,
      stored: 0,
      completed_in_business_terms: 0,
      unknown: 0,
    };

    let succeededCount = 0;
    let inFlightCount = 0;
    let unknownCount = 0;

    for (const item of active) {
      byGrade[item.gradedOutcome] += 1;
      if (isExcludedFromLearningAndRates(item.gradedOutcome)) {
        unknownCount += 1;
      } else if (isConfirmedSuccessGrade(item.gradedOutcome)) {
        succeededCount += 1;
      } else if (isInFlightGrade(item.gradedOutcome)) {
        inFlightCount += 1;
      }
    }

    const totalOutcomes = active.length;
    const knownOutcomesCount = totalOutcomes - unknownCount;
    const failedCount = 0; // Explicit failures are tracked in failure classes; `unknown` is NEVER counted as failure!

    return {
      workspaceId: context.workspace,
      totalOutcomes,
      byGrade,
      succeededCount,
      inFlightCount,
      failedCount,
      unknownCount,
      unknownRate: totalOutcomes > 0 ? Number((unknownCount / totalOutcomes).toFixed(4)) : 0,
      knownOutcomesCount,
      successRate: knownOutcomesCount > 0 ? Number((succeededCount / knownOutcomesCount).toFixed(4)) : null,
      businessCompletionRate: knownOutcomesCount > 0
        ? Number((byGrade.completed_in_business_terms / knownOutcomesCount).toFixed(4))
        : null,
      excludedFromLearningCount: unknownCount,
    };
  }

  const gradedSummarySchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [
      "workspaceId",
      "totalOutcomes",
      "byGrade",
      "succeededCount",
      "inFlightCount",
      "failedCount",
      "unknownCount",
      "unknownRate",
      "knownOutcomesCount",
      "successRate",
      "businessCompletionRate",
      "excludedFromLearningCount",
    ],
    properties: {
      workspaceId: nonempty,
      totalOutcomes: nonNegInt,
      byGrade: {
        type: "object",
        additionalProperties: false,
        required: [...GRADED_OUTCOME_STATES],
        properties: {
          sent: nonNegInt,
          accepted: nonNegInt,
          stored: nonNegInt,
          completed_in_business_terms: nonNegInt,
          unknown: nonNegInt,
        },
      },
      succeededCount: nonNegInt,
      inFlightCount: nonNegInt,
      failedCount: nonNegInt,
      unknownCount: nonNegInt,
      unknownRate: { type: "number", minimum: 0, maximum: 1 },
      knownOutcomesCount: nonNegInt,
      successRate: { type: ["number", "null"] },
      businessCompletionRate: { type: ["number", "null"] },
      excludedFromLearningCount: nonNegInt,
    },
  };

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: (context) =>
      context.role === "guest"
        ? { state: "unsupported", reason: "Guests cannot access outside graded outcomes." }
        : { state: "ready" },
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    define<RecordGradedOutcomeInput>({
      id: AUTOMATION_OUTCOME_CAPABILITIES.record,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: false,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection" }],
      description: "Records or advances an outside system write's Y.3 graded outcome (sent, accepted, stored, completed_in_business_terms, or unknown) using the operation's confirmation method, attributing completed_in_business_terms as the highest-weight N.6 label while excluding unknown.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["correlationId", "connectionId", "operationId"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200 },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Correlation ID linking the outside write to its process, AI outputs, and decision." },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          operationId: { type: "string", minLength: 1, maxLength: 200 },
          confirmationMethod: { type: "string", minLength: 1, maxLength: 64, description: "Confirmation method (e.g. http_2xx, webhook_receipt, poll_status, erp_business_event). Defaults to the connection operation's declared method." },
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES], description: "Explicit Y.3 outcome grade; if omitted, derived from httpStatus and confirmationMethod." },
          httpStatus: { type: "integer", minimum: 100, maximum: 599, description: "Optional HTTP status code used to classify initial grade when gradedOutcome is omitted (e.g. 202 with no receipt -> accepted)." },
          receipt: freeObj,
          externalRecord: externalRecordSchema,
          validFrom: { type: ["integer", "string"], description: "Valid-time timestamp (epoch ms or ISO-8601) when this business/technical state took effect." },
          aiOutputId: { type: "string", minLength: 1, maxLength: 200 },
          taskId: { type: "string", minLength: 1, maxLength: 200 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["outcome", "excludedFromLearning"],
        properties: {
          outcome: outsideGradedOutcomeSchema,
          excludedFromLearning: { type: "boolean" },
          labelAttribution: freeObj,
        },
      },
    }, (input, context) => recordOutcome(context, input)),

    define<ListGradedOutcomesInput>({
      id: AUTOMATION_OUTCOME_CAPABILITIES.list,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "Lists recorded Y.3 graded outcomes for outside writes filtered by correlation, decision, connection, operation, AI output, or grade, optionally including superseded progression history.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          operationId: { type: "string", minLength: 1, maxLength: 200 },
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
          aiOutputId: { type: "string", minLength: 1, maxLength: 200 },
          taskId: { type: "string", minLength: 1, maxLength: 200 },
          includeSuperseded: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 1000 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["outcomes"],
        properties: {
          outcomes: { type: "array", items: outsideGradedOutcomeSchema },
        },
      },
    }, (input, context) => listOutcomes(context, input)),

    define<SummarizeGradedOutcomesInput>({
      id: AUTOMATION_OUTCOME_CAPABILITIES.summary,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "Summarizes active Y.3 graded outcomes with strict isolation of unknown outcomes: unknownCount and unknownRate are reported separately and strictly excluded from succeededCount, failedCount, successRate, and learning counts.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          operationId: { type: "string", minLength: 1, maxLength: 200 },
          processId: { type: "string", minLength: 1, maxLength: 200 },
          departmentId: { type: "string", minLength: 1, maxLength: 200 },
          sinceMs: nonNegInt,
          untilMs: nonNegInt,
        },
      },
      output: gradedSummarySchema,
    }, (input, context) => summarizeOutcomes(context, input)),
  ];

  return {
    recordOutcome,
    listOutcomes,
    summarizeOutcomes,
    capabilities,
  };
}
