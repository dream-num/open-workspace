import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  GRADED_OUTCOME_STATES,
  isConfirmedSuccessGrade,
  isExcludedFromLearningAndRates,
  isInFlightGrade,
  type GradedOutcomeState,
} from "@open-workspace/core/outcomes-stages";
import {
  extractOtelGenAiTelemetry,
  MAX_OTEL_GENAI_PAYLOAD_BYTES,
  NO_INTERNAL_TELEMETRY_LABEL,
  OTEL_GENAI_TELEMETRY_LABEL,
  OUTSIDE_AGENT_CHANNELS,
  OUTSIDE_AGENT_FEEDBACK_VERDICTS,
  OUTSIDE_AGENT_STATUSES,
  OUTSIDE_AGENT_TELEMETRY_CAPABILITIES,
  outsideAgentTelemetryRecordSchema,
  outsideAgentTelemetrySummarySchema,
  type OutsideAgentChannel,
  type OutsideAgentFeedbackVerdict,
  type OutsideAgentQualityEntry,
  type OutsideAgentStatus,
  type OutsideAgentTelemetryRecord,
  type OutsideAgentTelemetrySummary,
} from "@open-workspace/core/outside-health-telemetry";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  memoryOutsideHealthTelemetry,
  type OutsideHealthTelemetryRepository,
} from "@open-workspace/server-core/outside-health-telemetry";
import { getMinimumGroupSize, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import { evaluateDepartmentPrivacy } from "./stage-metrics.ts";

/*
 * Part Y.7 (BP79; XSY-BP-007):
 * Outside Agents Judged by Outcomes & Optional OpenTelemetry GenAI Telemetry.
 *
 * - Extracts optional OpenTelemetry GenAI semantic conventions (`gen_ai.system`,
 *   `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`,
 *   `gen_ai.usage.cost`) from MCP `_meta`, A2A task metadata, inbound `x-otel-genai-*` headers,
 *   or explicit validated fields — rejecting malformed/oversized payloads.
 * - When absent, ALWAYS records `telemetryPresent: false` and `telemetryLabel: "no internal telemetry"`.
 * - Evaluates outside-agent quality strictly on Y.3 graded outcomes (isolating `unknown`) and
 *   Part X feedback — NEVER penalizing an outside agent for lacking internal telemetry!
 * - Respects S.1 privacy (zero individual employee ranking; suppresses undersized departments).
 * - Works 100% with ZERO workspace model configured (P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export interface OutsideAgentTelemetryServiceOptions {
  repository?: OutsideHealthTelemetryRepository;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  decisions?: () => ProjectRecordsPort | undefined;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  memberships?: Memberships;
  now?: () => number;
}

export interface RecordOutsideAgentTelemetryInput {
  id?: string;
  agentId: string;
  grantId?: string;
  actorUserId?: string;
  decisionId?: string;
  correlationId?: string;
  channel?: OutsideAgentChannel;
  operationName: string;
  status?: OutsideAgentStatus;
  gradedOutcome?: GradedOutcomeState;
  feedbackVerdict?: OutsideAgentFeedbackVerdict;
  durationMs?: number;
  /** Optional MCP `_meta` or A2A task metadata payload containing `gen_ai.*` attributes. */
  meta?: Record<string, unknown>;
  /** Optional inbound headers (`x-otel-genai-*` / `x-otel-genai`). */
  headers?: Record<string, unknown>;
  genAiSystem?: string;
  genAiRequestModel?: string;
  genAiInputTokens?: number;
  genAiOutputTokens?: number;
  genAiCostUsd?: number;
  metadata?: Record<string, unknown>;
}

export interface SummarizeOutsideAgentTelemetryInput {
  agentId?: string;
  decisionId?: string;
  correlationId?: string;
  channel?: OutsideAgentChannel;
  telemetryPresent?: boolean;
  departmentId?: string;
  sinceMs?: number;
  untilMs?: number;
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot record or inspect outside agent telemetry.");
  }
}

export function createOutsideAgentTelemetryService(options: OutsideAgentTelemetryServiceOptions) {
  const repository = options.repository ?? memoryOutsideHealthTelemetry();
  const { adminPrivileges, decisions, minimumGroupSize, memberships } = options;
  const now = options.now ?? Date.now;

  async function hasOrgReadPrivilege(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    const svc = adminPrivileges?.();
    if (svc) {
      if (await svc.isUnrestrictedAdmin(context)) return true;
      const scope = await svc.scopeForPrivileges(context, [
        "automation.connections.manage",
        "automation.flows.manage",
        "models.process.manage",
        "admin.incidents.manage",
        "ops.aiops.view",
        "admin.reports.read",
        "models.trace.read",
      ]);
      return scope?.mode === "organization";
    }
    return administers(context.role) || context.scopes.includes("admin");
  }

  async function hasOrgWritePrivilege(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    const svc = adminPrivileges?.();
    if (svc) {
      if (await svc.isUnrestrictedAdmin(context)) return true;
      const scope = await svc.scopeForPrivileges(context, [
        "automation.connections.manage",
        "automation.flows.manage",
        "models.process.manage",
        "admin.incidents.manage",
      ]);
      return scope?.mode === "organization";
    }
    return administers(context.role) || context.scopes.includes("admin");
  }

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
        throw new WorkspaceError("forbidden", "You do not have permission to record outside agent telemetry on this decision.");
      }
    }
  }

  async function recordTelemetry(
    context: ExecutionContext,
    input: RecordOutsideAgentTelemetryInput,
  ): Promise<OutsideAgentTelemetryRecord> {
    assertNonGuest(context);
    const agentId = input.agentId?.trim();
    const operationName = input.operationName?.trim();
    if (!agentId) throw new WorkspaceError("invalid_input", "agentId is required.");
    if (!operationName) throw new WorkspaceError("invalid_input", "operationName is required.");

    if (input.metadata !== undefined) {
      if (typeof input.metadata !== "object" || input.metadata === null || Array.isArray(input.metadata)) {
        throw new WorkspaceError("invalid_input", "metadata must be a JSON object.");
      }
      let serialized: string;
      try {
        serialized = JSON.stringify(input.metadata);
      } catch {
        throw new WorkspaceError("invalid_input", "metadata must be serializable JSON.");
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_OTEL_GENAI_PAYLOAD_BYTES) {
        throw new WorkspaceError(
          "invalid_input",
          `metadata exceeds maximum allowed size (${MAX_OTEL_GENAI_PAYLOAD_BYTES} bytes).`,
        );
      }
    }

    const decisionId = input.decisionId?.trim() || undefined;
    const canWriteOrg = await hasOrgWritePrivilege(context);
    const isDelegatedOrAgent = Boolean(context.delegation) || context.actor.kind === "agent";

    if (!canWriteOrg) {
      const callerGrantId = input.grantId?.trim();
      if (callerGrantId && callerGrantId !== context.delegation?.grant) {
        throw new WorkspaceError(
          "forbidden",
          "Callers without organization telemetry write privileges cannot specify or override grantId.",
        );
      }
      const callerActorUserId = input.actorUserId?.trim();
      if (callerActorUserId && callerActorUserId !== context.actor.id) {
        throw new WorkspaceError(
          "forbidden",
          "Callers without organization telemetry write privileges cannot specify or override actorUserId.",
        );
      }

      if (isDelegatedOrAgent) {
        const authenticatedAgentId = context.delegation ? context.delegation.client : context.actor.id;
        if (agentId !== authenticatedAgentId) {
          throw new WorkspaceError(
            "forbidden",
            "Delegated or agent callers may only record telemetry for their own authenticated agent identity.",
          );
        }
        if (decisionId) {
          await requireDecisionAccess(context, decisionId, "edit");
        }
      } else {
        if (!decisionId) {
          throw new WorkspaceError(
            "forbidden",
            "Recording organization-wide outside agent telemetry requires administrator or automation write privileges.",
          );
        }
        await requireDecisionAccess(context, decisionId, "edit");
      }
    }

    // Extract & validate optional OTel GenAI telemetry from explicit fields / body meta / body headers,
    // falling back to validated inbound context.otelGenAi (from HTTP headers or MCP _meta).
    const bodyExtracted = extractOtelGenAiTelemetry({
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(input.headers !== undefined ? { headers: input.headers } : {}),
      explicit: {
        ...(input.genAiSystem !== undefined ? { genAiSystem: input.genAiSystem } : {}),
        ...(input.genAiRequestModel !== undefined ? { genAiRequestModel: input.genAiRequestModel } : {}),
        ...(input.genAiInputTokens !== undefined ? { genAiInputTokens: input.genAiInputTokens } : {}),
        ...(input.genAiOutputTokens !== undefined ? { genAiOutputTokens: input.genAiOutputTokens } : {}),
        ...(input.genAiCostUsd !== undefined ? { genAiCostUsd: input.genAiCostUsd } : {}),
      },
    });
    const otel = bodyExtracted.telemetryPresent
      ? bodyExtracted
      : context.otelGenAi?.telemetryPresent
        ? context.otelGenAi
        : { telemetryPresent: false, telemetryLabel: NO_INTERNAL_TELEMETRY_LABEL };

    const channel: OutsideAgentChannel = input.channel
      ?? (context.channel === "mcp" ? "mcp" : "http");
    const status: OutsideAgentStatus = input.status ?? "ok";
    const recordedAt = now();
    const resolvedGrantId = canWriteOrg
      ? (input.grantId?.trim() || context.delegation?.grant)
      : context.delegation?.grant;
    const resolvedActorUserId = canWriteOrg
      ? (input.actorUserId?.trim() || (context.actor.kind === "person" ? context.actor.id : undefined))
      : (context.actor.kind === "person" || context.actor.kind === "agent" ? context.actor.id : undefined);

    const record: OutsideAgentTelemetryRecord = {
      id: input.id?.trim() || randomUUID(),
      workspaceId: context.workspace,
      agentId,
      ...(resolvedGrantId ? { grantId: resolvedGrantId } : {}),
      ...(resolvedActorUserId ? { actorUserId: resolvedActorUserId } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(input.correlationId?.trim() || context.correlationId
        ? { correlationId: input.correlationId?.trim() || context.correlationId }
        : {}),
      channel,
      operationName,
      status,
      ...(input.gradedOutcome ? { gradedOutcome: input.gradedOutcome } : {}),
      ...(input.feedbackVerdict ? { feedbackVerdict: input.feedbackVerdict } : {}),
      telemetryPresent: otel.telemetryPresent,
      telemetryLabel: otel.telemetryPresent ? OTEL_GENAI_TELEMETRY_LABEL : NO_INTERNAL_TELEMETRY_LABEL,
      ...(otel.genAiSystem ? { genAiSystem: otel.genAiSystem } : {}),
      ...(otel.genAiRequestModel ? { genAiRequestModel: otel.genAiRequestModel } : {}),
      ...(otel.genAiInputTokens !== undefined ? { genAiInputTokens: otel.genAiInputTokens } : {}),
      ...(otel.genAiOutputTokens !== undefined ? { genAiOutputTokens: otel.genAiOutputTokens } : {}),
      ...(otel.genAiCostUsd !== undefined ? { genAiCostUsd: otel.genAiCostUsd } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(input.durationMs)) } : {}),
      recordedAt,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    return repository.putAgentTelemetry(record);
  }

  async function summarizeTelemetry(
    context: ExecutionContext,
    input: SummarizeOutsideAgentTelemetryInput = {},
  ): Promise<OutsideAgentTelemetrySummary> {
    assertNonGuest(context);
    const decisionId = input.decisionId?.trim() || undefined;
    const departmentId = input.departmentId?.trim() || undefined;
    const isAdmin = await hasOrgReadPrivilege(context);

    if (decisionId) {
      if (!isAdmin) await requireDecisionAccess(context, decisionId, "read");
    } else if (!isAdmin) {
      throw new WorkspaceError(
        "forbidden",
        "Summarizing workspace-wide outside agent telemetry requires administrator, automation, or ops privileges.",
      );
    }

    // S.1 privacy: suppress undersized departments so individual employees are never exposed or ranked.
    let allowedDepartmentUsers: Set<string> | undefined;
    if (departmentId) {
      const minGroupSize = await getMinimumGroupSize(minimumGroupSize?.(), context.workspace);
      const privacy = await evaluateDepartmentPrivacy(memberships, context.workspace, minGroupSize);
      if (memberships?.departmentExists && !(await memberships.departmentExists(context.workspace, departmentId))) {
        throw new WorkspaceError("not_found", `Department "${departmentId}" does not exist or is archived.`);
      }
      const deptUsers = privacy.usersByDept.get(departmentId);
      const headcount = deptUsers?.size ?? 0;
      if (!deptUsers || headcount < minGroupSize || privacy.suppressedDeptIds.has(departmentId)) {
        return {
          workspaceId: context.workspace,
          modelFreeEvaluation: true,
          totalCalls: 0,
          agents: [],
        };
      }
      allowedDepartmentUsers = deptUsers;
    }

    const fetchedRows = await repository.listAgentTelemetry(context.workspace, {
      ...(input.agentId?.trim() ? { agentId: input.agentId.trim() } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(input.correlationId?.trim() ? { correlationId: input.correlationId.trim() } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.telemetryPresent !== undefined ? { telemetryPresent: input.telemetryPresent } : {}),
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
      limit: 5000,
    });
    const rows = allowedDepartmentUsers
      ? fetchedRows.filter((row) => row.actorUserId !== undefined && allowedDepartmentUsers.has(row.actorUserId))
      : fetchedRows;

    interface Bucket {
      agentId: string;
      totalCalls: number;
      okCount: number;
      errorCount: number;
      refusedCount: number;
      telemetryPresentCount: number;
      noTelemetryCount: number;
      succeededOutcomesCount: number;
      inFlightOutcomesCount: number;
      unknownOutcomesCount: number;
      feedbackCount: number;
      positiveFeedbackCount: number;
      negativeFeedbackCount: number;
      neutralFeedbackCount: number;
      totalInputTokens: number;
      totalOutputTokens: number;
      totalCostUsd: number;
      modelsSeen: Set<string>;
      systemsSeen: Set<string>;
      durationSumMs: number;
      durationCount: number;
    }

    const buckets = new Map<string, Bucket>();
    for (const row of rows) {
      let b = buckets.get(row.agentId);
      if (!b) {
        b = {
          agentId: row.agentId,
          totalCalls: 0,
          okCount: 0,
          errorCount: 0,
          refusedCount: 0,
          telemetryPresentCount: 0,
          noTelemetryCount: 0,
          succeededOutcomesCount: 0,
          inFlightOutcomesCount: 0,
          unknownOutcomesCount: 0,
          feedbackCount: 0,
          positiveFeedbackCount: 0,
          negativeFeedbackCount: 0,
          neutralFeedbackCount: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCostUsd: 0,
          modelsSeen: new Set<string>(),
          systemsSeen: new Set<string>(),
          durationSumMs: 0,
          durationCount: 0,
        };
        buckets.set(row.agentId, b);
      }

      b.totalCalls += 1;
      if (row.status === "ok") b.okCount += 1;
      else if (row.status === "error") b.errorCount += 1;
      else b.refusedCount += 1;

      if (row.telemetryPresent) b.telemetryPresentCount += 1;
      else b.noTelemetryCount += 1;

      if (row.gradedOutcome) {
        if (isExcludedFromLearningAndRates(row.gradedOutcome)) {
          b.unknownOutcomesCount += 1;
        } else if (isConfirmedSuccessGrade(row.gradedOutcome)) {
          b.succeededOutcomesCount += 1;
        } else if (isInFlightGrade(row.gradedOutcome)) {
          b.inFlightOutcomesCount += 1;
        }
      }

      if (row.feedbackVerdict) {
        b.feedbackCount += 1;
        if (row.feedbackVerdict === "positive") b.positiveFeedbackCount += 1;
        else if (row.feedbackVerdict === "negative") b.negativeFeedbackCount += 1;
        else b.neutralFeedbackCount += 1;
      }

      if (row.genAiInputTokens !== undefined) b.totalInputTokens += row.genAiInputTokens;
      if (row.genAiOutputTokens !== undefined) b.totalOutputTokens += row.genAiOutputTokens;
      if (row.genAiCostUsd !== undefined) b.totalCostUsd += row.genAiCostUsd;
      if (row.genAiRequestModel) b.modelsSeen.add(row.genAiRequestModel);
      if (row.genAiSystem) b.systemsSeen.add(row.genAiSystem);
      if (row.durationMs !== undefined) {
        b.durationSumMs += row.durationMs;
        b.durationCount += 1;
      }
    }

    const agents: OutsideAgentQualityEntry[] = [...buckets.values()]
      .sort((a, b) => b.totalCalls - a.totalCalls || a.agentId.localeCompare(b.agentId))
      .map((b) => {
        const knownOutcomesCount = b.succeededOutcomesCount + b.inFlightOutcomesCount;
        const totalGraded = knownOutcomesCount + b.unknownOutcomesCount;
        const telemetryLabel: OutsideAgentQualityEntry["telemetryLabel"] =
          b.telemetryPresentCount === 0
            ? NO_INTERNAL_TELEMETRY_LABEL
            : b.noTelemetryCount === 0
              ? OTEL_GENAI_TELEMETRY_LABEL
              : "mixed";
        return {
          agentId: b.agentId,
          totalCalls: b.totalCalls,
          okCount: b.okCount,
          errorCount: b.errorCount,
          refusedCount: b.refusedCount,
          telemetryPresentCount: b.telemetryPresentCount,
          noTelemetryCount: b.noTelemetryCount,
          telemetryLabel,
          knownOutcomesCount,
          succeededOutcomesCount: b.succeededOutcomesCount,
          inFlightOutcomesCount: b.inFlightOutcomesCount,
          unknownOutcomesCount: b.unknownOutcomesCount,
          unknownOutcomeRate: totalGraded > 0 ? Number((b.unknownOutcomesCount / totalGraded).toFixed(4)) : 0,
          outcomeSuccessRate: knownOutcomesCount > 0 ? Number((b.succeededOutcomesCount / knownOutcomesCount).toFixed(4)) : null,
          feedbackCount: b.feedbackCount,
          positiveFeedbackCount: b.positiveFeedbackCount,
          negativeFeedbackCount: b.negativeFeedbackCount,
          neutralFeedbackCount: b.neutralFeedbackCount,
          positiveFeedbackRate: b.feedbackCount > 0 ? Number((b.positiveFeedbackCount / b.feedbackCount).toFixed(4)) : null,
          totalInputTokens: b.totalInputTokens,
          totalOutputTokens: b.totalOutputTokens,
          totalCostUsd: Number(b.totalCostUsd.toFixed(6)),
          modelsSeen: [...b.modelsSeen].sort(),
          systemsSeen: [...b.systemsSeen].sort(),
          averageDurationMs: b.durationCount > 0 ? Math.round(b.durationSumMs / b.durationCount) : null,
          telemetryPenalized: false,
        };
      });

    return {
      workspaceId: context.workspace,
      modelFreeEvaluation: true,
      totalCalls: rows.length,
      agents,
    };
  }

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: (context) =>
      context.role === "guest"
        ? { state: "unsupported", reason: "Guests cannot access outside agent telemetry." }
        : { state: "ready" },
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    define<RecordOutsideAgentTelemetryInput>({
      id: OUTSIDE_AGENT_TELEMETRY_CAPABILITIES.record,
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
      description: "Records an outside agent interaction with optional OpenTelemetry GenAI semantic conventions (gen_ai.*) from MCP _meta, A2A metadata, or x-otel-genai-* headers, explicitly labeling absent telemetry as \"no internal telemetry\" without penalizing the agent.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["agentId", "operationName"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200 },
          agentId: { type: "string", minLength: 1, maxLength: 200, description: "Outside agent identifier." },
          grantId: { type: "string", minLength: 1, maxLength: 200 },
          actorUserId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          channel: { type: "string", enum: [...OUTSIDE_AGENT_CHANNELS], description: "Protocol channel (mcp, a2a, or http)." },
          operationName: { type: "string", minLength: 1, maxLength: 200, description: "Operation or tool invoked by or on the outside agent." },
          status: { type: "string", enum: [...OUTSIDE_AGENT_STATUSES], description: "Call status (ok, error, or refused)." },
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES], description: "Optional Y.3 graded business outcome (unknown is isolated from success/failure rates)." },
          feedbackVerdict: { type: "string", enum: [...OUTSIDE_AGENT_FEEDBACK_VERDICTS], description: "Optional Part X feedback verdict (positive, negative, neutral)." },
          durationMs: nonNegInt,
          meta: { ...freeObj, description: "Optional MCP _meta or A2A metadata object carrying OpenTelemetry GenAI attributes." },
          headers: { ...freeObj, description: "Optional inbound HTTP headers (x-otel-genai-* or JSON x-otel-genai)." },
          genAiSystem: { type: "string", minLength: 1, maxLength: 128 },
          genAiRequestModel: { type: "string", minLength: 1, maxLength: 128 },
          genAiInputTokens: nonNegInt,
          genAiOutputTokens: nonNegInt,
          genAiCostUsd: { type: "number", minimum: 0 },
          metadata: freeObj,
        },
      },
      output: outsideAgentTelemetryRecordSchema,
    }, (input, context) => recordTelemetry(context, input)),

    define<SummarizeOutsideAgentTelemetryInput>({
      id: OUTSIDE_AGENT_TELEMETRY_CAPABILITIES.summary,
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
      description: "Summarizes outside agent quality strictly from Y.3 graded outcomes (isolating unknown) and Part X feedback alongside optional OpenTelemetry GenAI usage or \"no internal telemetry\", respecting S.1 privacy with zero individual employee ranking and zero workspace model required.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          agentId: { type: "string", minLength: 1, maxLength: 200 },
          decisionId: { type: "string", minLength: 1, maxLength: 200 },
          correlationId: { type: "string", minLength: 1, maxLength: 200 },
          channel: { type: "string", enum: [...OUTSIDE_AGENT_CHANNELS] },
          telemetryPresent: { type: "boolean" },
          departmentId: { type: "string", minLength: 1, maxLength: 200 },
          sinceMs: nonNegInt,
          untilMs: nonNegInt,
        },
      },
      output: outsideAgentTelemetrySummarySchema,
    }, (input, context) => summarizeTelemetry(context, input)),
  ];

  return {
    recordTelemetry,
    summarizeTelemetry,
    capabilities,
  };
}

export type OutsideAgentTelemetryService = ReturnType<typeof createOutsideAgentTelemetryService>;
