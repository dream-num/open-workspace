import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  FAILURE_CLASSES,
  processStageTimingSchema,
  STAGE_TIME_CLASSES,
  type ProcessStageTimingRecord,
  type StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import {
  AUTOMATION_TRACE_CAPABILITIES,
  crossSystemTraceSpanSchema,
  declaredProcessDriverSchema,
  deriveTraceId,
  formatTraceparent,
  generateSpanId,
  isValidTraceId,
  parseTraceparent,
  storedExternalRecordReferenceSchema,
  TRACE_REFS_DRIVERS_EVENTS,
  TRACE_SPAN_CHANNELS,
  TRACE_SPAN_DIRECTIONS,
  TRACE_SPAN_STATUSES,
  type CrossSystemTraceSpan,
  type DeclaredProcessDriver,
  type TraceSpanChannel,
  type TraceSpanStatus,
  type TraceStageBucket,
  type TraceSummaryEntry,
  type UnifiedTraceTimeline,
} from "@open-workspace/core/trace-propagation";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DecisionsPort } from "@open-workspace/server-core/decisions";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { CrossSystemOutcomesRepository } from "@open-workspace/server-core/outcomes-stages";
import {
  memoryCrossSystemTraces,
  type CrossSystemTracesRepository,
} from "@open-workspace/server-core/trace-propagation";
import { buildExternalReferenceView } from "./external-references.ts";
import {
  canAccessConnectionLive,
  hasConnectionsAdminPrivilege,
  isExternalReferenceReadableLive,
} from "./knowledge-outside-record-anchor.ts";
import type { AutomationRepository } from "./repository.ts";

/*
 * Part Y.1 (BP78; XSY-BP-001, XSY-BP-AT-01):
 * Rights-Filtered Unified Distributed Trace Timeline across Tasks, Flow Steps, Outside Requests,
 * Stage Timings (Y.2), External Record References (Y.4), and Declared Drivers (Y.5).
 *
 * STRICT RIGHTS FILTERING:
 *   - Guests are always refused.
 *   - Every span, stage timing, external reference, and declared driver is re-checked against the
 *     caller's live permissions on its referenced decision, flow run, connection, and incident.
 *   - Non-admins NEVER see AIOps incident IDs or incident spans, and NEVER dump workspace-wide or
 *     private traces of other people!
 *   - Operates 100% unconditionally without any AI model configured (Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };

export const traceSpanEvents: readonly EventDefinition[] = [
  {
    type: TRACE_REFS_DRIVERS_EVENTS.spanRecorded,
    version: 1,
    resource: "automation.run",
    description: "A cross-system W3C traceparent span was recorded for an inbound, outbound, or internal workspace hop.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "traceId", "spanId", "correlationId", "traceparent", "direction", "channel", "operationName", "status", "startedAt", "durationMs"],
      properties: {
        id: nonempty,
        traceId: { type: "string", pattern: "^[0-9a-f]{32}$" },
        spanId: { type: "string", pattern: "^[0-9a-f]{16}$" },
        correlationId: nonempty,
        traceparent: { type: "string", pattern: "^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$" },
        direction: { type: "string", enum: [...TRACE_SPAN_DIRECTIONS] },
        channel: { type: "string", enum: [...TRACE_SPAN_CHANNELS] },
        operationName: nonempty,
        status: { type: "string", enum: [...TRACE_SPAN_STATUSES] },
        startedAt: nonNegInt,
        durationMs: nonNegInt,
        connectionId: nonempty,
        decisionId: nonempty,
        flowRunId: nonempty,
        stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
        failureClass: { type: "string", enum: [...FAILURE_CLASSES] },
      },
    },
  },
];

export interface TraceTimelineInput {
  traceId?: string;
  traceparent?: string;
  correlationId?: string;
  flowRunId?: string;
  decisionId?: string;
  incidentId?: string;
  limit?: number;
}

export interface TraceListInput {
  decisionId?: string;
  flowRunId?: string;
  connectionId?: string;
  correlationId?: string;
  channel?: TraceSpanChannel;
  status?: TraceSpanStatus;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface TraceTimelineServiceOptions {
  repository?: CrossSystemTracesRepository;
  outcomesRepository?: CrossSystemOutcomesRepository;
  automationRepository?: AutomationRepository;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  memberships?: Pick<Memberships, "groupsOf">;
  decisions?: () => DecisionsPort | undefined;
  flowsVisible?: (context: ExecutionContext, flowId: string) => Promise<boolean>;
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot inspect cross-system distributed traces.");
  }
}

export function createTraceTimelineService(options: TraceTimelineServiceOptions) {
  const repository = options.repository ?? memoryCrossSystemTraces();
  const { outcomesRepository, automationRepository, adminPrivileges, memberships, decisions, flowsVisible } = options;
  const accessDeps = { automationRepository, adminPrivileges, memberships, decisions };

  async function hasOpsAdminAccess(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    const svc = adminPrivileges?.();
    if (svc) {
      if (await svc.isUnrestrictedAdmin(context)) return true;
      const scope = await svc.scopeForPrivileges(context, ["admin.aiops.manage", "automation.flows.manage", "automation.connections.manage"]);
      return scope?.mode === "organization";
    }
    return hasConnectionsAdminPrivilege(context, adminPrivileges);
  }

  /** Per-request memoized permission checks so large timelines verify live ACLs quickly. */
  function createAccessCache(context: ExecutionContext, isOpsAdmin: boolean) {
    const decisionCache = new Map<string, boolean>();
    const runCache = new Map<string, { allowed: boolean; flowId?: string }>();
    const connCache = new Map<string, boolean>();

    const canReadDecision = async (decisionId: string): Promise<boolean> => {
      if (isOpsAdmin) return true;
      const cached = decisionCache.get(decisionId);
      if (cached !== undefined) return cached;
      const port = decisions?.();
      if (!port) {
        decisionCache.set(decisionId, false);
        return false;
      }
      const found = await port.getDecision(context, decisionId).catch(() => undefined);
      const allowed = Boolean(found);
      decisionCache.set(decisionId, allowed);
      return allowed;
    };

    const canReadRun = async (flowRunId: string): Promise<{ allowed: boolean; flowId?: string }> => {
      const cached = runCache.get(flowRunId);
      if (cached !== undefined) return cached;
      const docRun = automationRepository
        ? await automationRepository.documentRun(context.workspace, flowRunId).catch(() => undefined)
        : undefined;
      if (isOpsAdmin) {
        const res = { allowed: true, ...(docRun?.flow ? { flowId: docRun.flow } : {}) };
        runCache.set(flowRunId, res);
        return res;
      }
      if (!docRun) {
        const res = { allowed: false };
        runCache.set(flowRunId, res);
        return res;
      }
      if (docRun.actor.id === context.actor.id) {
        const res = { allowed: true, flowId: docRun.flow };
        runCache.set(flowRunId, res);
        return res;
      }
      if (flowsVisible && (await flowsVisible(context, docRun.flow).catch(() => false))) {
        const res = { allowed: true, flowId: docRun.flow };
        runCache.set(flowRunId, res);
        return res;
      }
      const res = { allowed: false, flowId: docRun.flow };
      runCache.set(flowRunId, res);
      return res;
    };

    const canReadConnection = async (connectionId: string): Promise<boolean> => {
      if (isOpsAdmin) return true;
      const cached = connCache.get(connectionId);
      if (cached !== undefined) return cached;
      const allowed = await canAccessConnectionLive(context, connectionId, accessDeps);
      connCache.set(connectionId, allowed);
      return allowed;
    };

    const canReadSpan = async (span: CrossSystemTraceSpan): Promise<boolean> => {
      if (isOpsAdmin) return true;
      // Non-admins NEVER see AIOps incident spans or incidentIds!
      if (span.channel === "incident" || span.incidentId) return false;

      // Every attached resource must be readable by the caller (fail closed on ANY unreadable link!).
      let hasPositiveGrant = false;
      if (span.decisionId) {
        if (!(await canReadDecision(span.decisionId))) return false;
        hasPositiveGrant = true;
      }
      if (span.flowRunId) {
        const runAccess = await canReadRun(span.flowRunId);
        if (!runAccess.allowed) return false;
        hasPositiveGrant = true;
      }
      if (span.connectionId) {
        if (!(await canReadConnection(span.connectionId))) return false;
        hasPositiveGrant = true;
      }
      // If a span carries no decision/flowRun/connection linkage, only ops admins may see it.
      return hasPositiveGrant;
    };

    const canReadStage = async (stage: ProcessStageTimingRecord): Promise<boolean> => {
      if (isOpsAdmin) return true;
      let hasPositiveGrant = false;
      if (stage.decisionId) {
        if (!(await canReadDecision(stage.decisionId))) return false;
        hasPositiveGrant = true;
      }
      if (stage.flowRunId) {
        const runAccess = await canReadRun(stage.flowRunId);
        if (!runAccess.allowed) return false;
        hasPositiveGrant = true;
      }
      if (stage.connectionId) {
        if (!(await canReadConnection(stage.connectionId))) return false;
        hasPositiveGrant = true;
      }
      return hasPositiveGrant;
    };

    return { canReadDecision, canReadRun, canReadConnection, canReadSpan, canReadStage };
  }

  function sanitizeSpanForCaller(span: CrossSystemTraceSpan, isOpsAdmin: boolean): CrossSystemTraceSpan {
    if (isOpsAdmin) return span;
    const { incidentId: _incidentId, ...safe } = span;
    return safe;
  }

  async function timeline(context: ExecutionContext, input: TraceTimelineInput): Promise<UnifiedTraceTimeline> {
    assertNonGuest(context);
    const parsedTp = input.traceparent ? parseTraceparent(input.traceparent) : undefined;
    const rawTraceId = input.traceId?.trim() || parsedTp?.traceId || undefined;
    const correlationId = input.correlationId?.trim() || undefined;
    const flowRunId = input.flowRunId?.trim() || undefined;
    const decisionId = input.decisionId?.trim() || undefined;
    const incidentId = input.incidentId?.trim() || undefined;

    if (!rawTraceId && !correlationId && !flowRunId && !decisionId && !incidentId) {
      throw new WorkspaceError(
        "invalid_input",
        "Provide at least one selector: traceId, traceparent, correlationId, flowRunId, decisionId, or incidentId.",
      );
    }
    if (rawTraceId && !isValidTraceId(rawTraceId)) {
      throw new WorkspaceError("invalid_input", "traceId must be a valid non-zero 32-character lowercase hex W3C trace ID.");
    }

    const isOpsAdmin = await hasOpsAdminAccess(context);
    const access = createAccessCache(context, isOpsAdmin);

    // Explicit direct selector ACL checks (fail fast before probing!)
    if (incidentId && !isOpsAdmin) {
      throw new WorkspaceError("forbidden", "Inspecting incident traces requires administrator or operations privileges.");
    }
    if (decisionId && !(await access.canReadDecision(decisionId))) {
      throw new WorkspaceError("forbidden", "You do not have permission to view traces for this decision.");
    }
    let runCorrelation: string | undefined;
    let runFlowId: string | undefined;
    if (flowRunId) {
      const runAccess = await access.canReadRun(flowRunId);
      if (!runAccess.allowed) {
        throw new WorkspaceError("forbidden", "You do not have permission to view traces for this flow run.");
      }
      runFlowId = runAccess.flowId;
      const docRun = automationRepository
        ? await automationRepository.documentRun(context.workspace, flowRunId).catch(() => undefined)
        : undefined;
      runCorrelation = docRun?.correlationId;
    }

    const limit = Math.max(1, Math.min(2000, input.limit ?? 500));
    const candidateSpansMap = new Map<string, CrossSystemTraceSpan>();
    const addSpans = (list: readonly CrossSystemTraceSpan[]) => {
      for (const s of list) candidateSpansMap.set(s.id, s);
    };

    if (rawTraceId) {
      addSpans(await repository.listSpans(context.workspace, { traceId: rawTraceId, limit }));
    }
    const effectiveCorrelation = correlationId ?? runCorrelation;
    if (effectiveCorrelation) {
      addSpans(await repository.listSpans(context.workspace, { correlationId: effectiveCorrelation, limit }));
    }
    if (flowRunId) {
      addSpans(await repository.listSpans(context.workspace, { flowRunId, limit }));
    }
    if (decisionId) {
      addSpans(await repository.listSpans(context.workspace, { decisionId, limit }));
    }
    if (incidentId) {
      addSpans(await repository.listSpans(context.workspace, { incidentId, limit }));
    }

    // Expand across discovered traceIds / correlationIds so all hops of one trace stitch together.
    const discoveredTraceIds = new Set<string>([...(rawTraceId ? [rawTraceId] : [])]);
    const discoveredCorrelations = new Set<string>([...(effectiveCorrelation ? [effectiveCorrelation] : [])]);
    for (const s of candidateSpansMap.values()) {
      discoveredTraceIds.add(s.traceId);
      discoveredCorrelations.add(s.correlationId);
    }
    if (discoveredTraceIds.size > 0 && candidateSpansMap.size < limit) {
      for (const tid of discoveredTraceIds) {
        addSpans(await repository.listSpans(context.workspace, { traceId: tid, limit }));
      }
    }

    const allCandidates = [...candidateSpansMap.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    const readableSpans: CrossSystemTraceSpan[] = [];
    let redactedSpanCount = 0;

    for (const span of allCandidates) {
      if (await access.canReadSpan(span)) {
        readableSpans.push(sanitizeSpanForCaller(span, isOpsAdmin));
      } else {
        redactedSpanCount += 1;
      }
    }

    // Stitch BP77 stage timings (Y.2) for discovered correlations / decisionId / flowRunId.
    const stageMap = new Map<string, ProcessStageTimingRecord>();
    if (outcomesRepository) {
      const addStages = (rows: readonly ProcessStageTimingRecord[]) => {
        for (const r of rows) {
          stageMap.set(r.id, r);
          if (r.correlationId) discoveredCorrelations.add(r.correlationId);
        }
      };
      for (const cid of discoveredCorrelations) {
        addStages(await outcomesRepository.listStageTimings(context.workspace, { correlationId: cid, limit }));
      }
      if (decisionId) {
        addStages(await outcomesRepository.listStageTimings(context.workspace, { decisionId, limit }));
      }
      if (flowRunId) {
        addStages(await outcomesRepository.listStageTimings(context.workspace, { flowRunId, limit }));
      }
    }

    const readableStages: ProcessStageTimingRecord[] = [];
    for (const st of [...stageMap.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))) {
      if (await access.canReadStage(st)) {
        readableStages.push(st);
      } else {
        redactedSpanCount += 1;
      }
    }

    // Stitch Y.4 ExternalRecordReferences touched in this trace/correlation/decision.
    const refMap = new Map<string, ReturnType<typeof buildExternalReferenceView>>();
    const addRefs = async (rows: Awaited<ReturnType<CrossSystemTracesRepository["listExternalReferences"]>>) => {
      for (const row of rows) {
        if (refMap.has(row.id)) continue;
        if (await isExternalReferenceReadableLive(context, row, accessDeps)) {
          refMap.set(row.id, buildExternalReferenceView(row));
        }
      }
    };
    for (const cid of discoveredCorrelations) {
      await addRefs(await repository.listExternalReferences(context.workspace, { correlationId: cid, limit: 200 }));
    }
    if (decisionId) {
      await addRefs(await repository.listExternalReferences(context.workspace, { decisionId, limit: 200 }));
    }

    // Stitch Y.5 Declared Process Drivers for any flows / decisions linked to this trace.
    const flowIds = new Set<string>([...(runFlowId ? [runFlowId] : [])]);
    const decisionIds = new Set<string>([...(decisionId ? [decisionId] : [])]);
    for (const s of readableSpans) {
      if (s.decisionId) decisionIds.add(s.decisionId);
      if (s.sourceResourceType === "automation.flow" && s.sourceResourceId) flowIds.add(s.sourceResourceId);
      const metaFlow = typeof s.metadata?.flow === "string" ? s.metadata.flow : undefined;
      if (metaFlow) flowIds.add(metaFlow);
    }
    const driversMap = new Map<string, DeclaredProcessDriver>();
    for (const fid of flowIds) {
      const drv = await repository.findDriverByTarget(context.workspace, "flow", fid);
      if (drv) driversMap.set(drv.id, drv);
    }
    for (const did of decisionIds) {
      const listByDec = await repository.listDrivers(context.workspace, { targetKind: "decision_action", limit: 200 });
      for (const drv of listByDec) {
        if (drv.targetId === did || drv.targetId.startsWith(`${did}:`)) {
          driversMap.set(drv.id, drv);
        }
      }
    }

    // Strict non-admin privacy guard: if records exist for a queried traceId/correlationId and caller can read NONE -> forbidden!
    if (
      !isOpsAdmin
      && (rawTraceId || correlationId)
      && readableSpans.length === 0
      && readableStages.length === 0
      && refMap.size === 0
      && redactedSpanCount > 0
    ) {
      throw new WorkspaceError("forbidden", "You do not have permission to view this distributed trace.");
    }

    const primaryCorrelation = [...discoveredCorrelations][0] ?? effectiveCorrelation ?? flowRunId ?? decisionId ?? "trace";
    const resolvedTraceId = readableSpans[0]?.traceId ?? rawTraceId ?? deriveTraceId(primaryCorrelation);
    const resolvedTraceparent = readableSpans[0]?.traceparent ?? formatTraceparent(resolvedTraceId, generateSpanId(), true);

    // Aggregate separated Y.2 stage time buckets combining explicit stage timings with trace spans (without double-counting identical stage classes).
    const bucketMap = new Map<StageTimeClass, TraceStageBucket>();
    for (const cls of STAGE_TIME_CLASSES) {
      bucketMap.set(cls, { stageTimeClass: cls, count: 0, totalDurationMs: 0 });
    }
    const stageClassesCovered = new Set<StageTimeClass>();
    for (const st of readableStages) {
      const b = bucketMap.get(st.stageTimeClass)!;
      b.count += 1;
      b.totalDurationMs += st.durationMs;
      stageClassesCovered.add(st.stageTimeClass);
    }
    for (const sp of readableSpans) {
      if (!sp.stageTimeClass || stageClassesCovered.has(sp.stageTimeClass)) continue;
      const b = bucketMap.get(sp.stageTimeClass)!;
      b.count += 1;
      b.totalDurationMs += sp.durationMs ?? 0;
    }

    const byChannel: Record<string, number> = {};
    let totalDurationMs = 0;
    let hasErrors = false;
    for (const sp of readableSpans) {
      byChannel[sp.channel] = (byChannel[sp.channel] ?? 0) + 1;
      totalDurationMs += sp.durationMs ?? 0;
      if (sp.status === "error") hasErrors = true;
    }
    if (readableStages.length > 0) {
      const stagesTotal = readableStages.reduce((acc, st) => acc + st.durationMs, 0);
      totalDurationMs = Math.max(totalDurationMs, stagesTotal);
      if (readableStages.some((st) => Boolean(st.failureClass))) hasErrors = true;
    }

    return {
      traceId: resolvedTraceId,
      traceparent: resolvedTraceparent,
      correlationIds: [...discoveredCorrelations],
      spans: readableSpans,
      stages: readableStages,
      externalReferences: [...refMap.values()].map((v) => ({
        id: v.id,
        workspaceId: v.workspaceId,
        connectionId: v.connectionId,
        systemName: v.systemName,
        recordType: v.recordType,
        recordId: v.recordId,
        displayLabel: v.displayLabel,
        ...(v.field ? { field: v.field } : {}),
        ...(v.href ? { href: v.href } : {}),
        ...(v.lastSeenStatus ? { lastSeenStatus: v.lastSeenStatus } : {}),
        ...(v.lastSeenAt ? { lastSeenAt: v.lastSeenAt } : {}),
        ...(v.decisionId ? { decisionId: v.decisionId } : {}),
        ...(v.correlationId ? { correlationId: v.correlationId } : {}),
        createdAt: v.createdAt,
        updatedAt: v.updatedAt,
        createdBy: v.createdBy,
        statusAsOfText: v.statusAsOfText,
        anchorHref: v.anchorHref,
      })),
      drivers: [...driversMap.values()],
      summary: {
        totalSpans: readableSpans.length,
        totalDurationMs,
        redactedSpanCount,
        byStageTimeClass: STAGE_TIME_CLASSES.map((cls) => bucketMap.get(cls)!),
        byChannel,
        hasErrors,
      },
    };
  }

  async function list(context: ExecutionContext, input: TraceListInput): Promise<{ traces: TraceSummaryEntry[] }> {
    assertNonGuest(context);
    const isOpsAdmin = await hasOpsAdminAccess(context);
    const access = createAccessCache(context, isOpsAdmin);

    if (input.decisionId?.trim() && !(await access.canReadDecision(input.decisionId.trim()))) {
      throw new WorkspaceError("forbidden", "You do not have permission to list traces for this decision.");
    }
    if (input.flowRunId?.trim() && !(await access.canReadRun(input.flowRunId.trim())).allowed) {
      throw new WorkspaceError("forbidden", "You do not have permission to list traces for this flow run.");
    }
    if (input.connectionId?.trim() && !(await access.canReadConnection(input.connectionId.trim()))) {
      throw new WorkspaceError("forbidden", "You do not have permission to list traces for this connection.");
    }

    const spans = await repository.listSpans(context.workspace, {
      ...(input.decisionId?.trim() ? { decisionId: input.decisionId.trim() } : {}),
      ...(input.flowRunId?.trim() ? { flowRunId: input.flowRunId.trim() } : {}),
      ...(input.connectionId?.trim() ? { connectionId: input.connectionId.trim() } : {}),
      ...(input.correlationId?.trim() ? { correlationId: input.correlationId.trim() } : {}),
      ...(input.channel ? { channel: input.channel } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.untilMs !== undefined ? { untilMs: input.untilMs } : {}),
      limit: 2000,
    });

    const grouped = new Map<string, CrossSystemTraceSpan[]>();
    for (const sp of spans) {
      if (!(await access.canReadSpan(sp))) continue;
      const bucket = grouped.get(sp.traceId) ?? [];
      bucket.push(sanitizeSpanForCaller(sp, isOpsAdmin));
      grouped.set(sp.traceId, bucket);
    }

    const limit = Math.max(1, Math.min(200, input.limit ?? 50));
    const entries: TraceSummaryEntry[] = [];
    for (const [traceId, listSpans] of grouped) {
      const sorted = [...listSpans].sort((a, b) => a.startedAt - b.startedAt);
      const first = sorted[0];
      const startedAt = first.startedAt;
      const endedAt = Math.max(...sorted.map((s) => s.endedAt ?? s.startedAt));
      const totalDurationMs = sorted.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
      const channels = [...new Set(sorted.map((s) => s.channel))];
      const decisionIds = [...new Set(sorted.map((s) => s.decisionId).filter((v): v is string => Boolean(v)))];
      const flowRunIds = [...new Set(sorted.map((s) => s.flowRunId).filter((v): v is string => Boolean(v)))];
      const connectionIds = [...new Set(sorted.map((s) => s.connectionId).filter((v): v is string => Boolean(v)))];
      const status: TraceSpanStatus = sorted.some((s) => s.status === "error")
        ? "error"
        : sorted.some((s) => s.status === "pending")
          ? "pending"
          : "ok";
      const refs = await repository.listExternalReferences(context.workspace, { correlationId: first.correlationId, limit: 100 });
      let externalReferenceCount = 0;
      for (const r of refs) {
        if (await isExternalReferenceReadableLive(context, r, accessDeps)) externalReferenceCount += 1;
      }

      entries.push({
        traceId,
        traceparent: first.traceparent,
        correlationId: first.correlationId,
        spanCount: sorted.length,
        channels,
        status,
        startedAt,
        endedAt,
        totalDurationMs,
        decisionIds,
        flowRunIds,
        connectionIds,
        externalReferenceCount,
      });
    }

    entries.sort((a, b) => b.startedAt - a.startedAt || a.traceId.localeCompare(b.traceId));
    return { traces: entries.slice(0, limit) };
  }

  const timelineExternalRefSchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [...(storedExternalRecordReferenceSchema.required as string[]), "statusAsOfText", "anchorHref"],
    properties: {
      ...(storedExternalRecordReferenceSchema.properties as Record<string, JsonSchema>),
      statusAsOfText: nonempty,
      anchorHref: nonempty,
    },
  };

  const traceSummarySchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [
      "traceId",
      "traceparent",
      "correlationId",
      "spanCount",
      "channels",
      "status",
      "startedAt",
      "endedAt",
      "totalDurationMs",
      "decisionIds",
      "flowRunIds",
      "connectionIds",
      "externalReferenceCount",
    ],
    properties: {
      traceId: nonempty,
      traceparent: nonempty,
      correlationId: nonempty,
      spanCount: nonNegInt,
      channels: { type: "array", items: { type: "string", enum: [...TRACE_SPAN_CHANNELS] } },
      status: { type: "string", enum: [...TRACE_SPAN_STATUSES] },
      startedAt: nonNegInt,
      endedAt: nonNegInt,
      totalDurationMs: nonNegInt,
      decisionIds: { type: "array", items: nonempty },
      flowRunIds: { type: "array", items: nonempty },
      connectionIds: { type: "array", items: nonempty },
      externalReferenceCount: nonNegInt,
    },
  };

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    capability<TraceTimelineInput>({
      id: AUTOMATION_TRACE_CAPABILITIES.timeline,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.run" }],
      description: "Builds a rights-filtered chronological distributed trace timeline across flow steps, outside HTTP/MCP/A2A/CloudEvents hops, separated Y.2 stage timings, Y.4 external record references, and Y.5 declared process drivers.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          traceId: { type: "string", pattern: "^[0-9a-f]{32}$", description: "32-hex W3C Trace Context traceId." },
          traceparent: { type: "string", minLength: 1, maxLength: 128, description: "Full W3C traceparent header (`00-<32hex>-<16hex>-<2hex>`)." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Workspace correlation ID stitching all hops together." },
          flowRunId: { type: "string", minLength: 1, maxLength: 200, description: "Flow run ID whose trace timeline to open." },
          decisionId: { type: "string", minLength: 1, maxLength: 200, description: "Decision ID whose correlated cross-system trace timeline to open." },
          incidentId: { type: "string", minLength: 1, maxLength: 200, description: "AIOps incident ID (operations administrators only)." },
          limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum spans to return in the timeline (default 500)." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["traceId", "traceparent", "correlationIds", "spans", "stages", "externalReferences", "drivers", "summary"],
        properties: {
          traceId: nonempty,
          traceparent: nonempty,
          correlationIds: { type: "array", items: nonempty },
          spans: { type: "array", items: crossSystemTraceSpanSchema },
          stages: { type: "array", items: processStageTimingSchema },
          externalReferences: { type: "array", items: timelineExternalRefSchema },
          drivers: { type: "array", items: declaredProcessDriverSchema },
          summary: {
            type: "object",
            additionalProperties: false,
            required: ["totalSpans", "totalDurationMs", "redactedSpanCount", "byStageTimeClass", "byChannel", "hasErrors"],
            properties: {
              totalSpans: nonNegInt,
              totalDurationMs: nonNegInt,
              redactedSpanCount: nonNegInt,
              byStageTimeClass: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["stageTimeClass", "count", "totalDurationMs"],
                  properties: {
                    stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
                    count: nonNegInt,
                    totalDurationMs: nonNegInt,
                  },
                },
              },
              byChannel: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
              hasErrors: { type: "boolean" },
            },
          },
        },
      },
    }, (input, context) => timeline(context, input)),

    capability<TraceListInput>({
      id: AUTOMATION_TRACE_CAPABILITIES.list,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.run" }],
      description: "Lists recent cross-system distributed traces grouped by W3C traceId, strictly filtered to traces where the caller holds live read access on linked flows, decisions, or connections.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          decisionId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by linked decision ID." },
          flowRunId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by flow run ID." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by outside connection ID." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by workspace correlation ID." },
          channel: { type: "string", enum: [...TRACE_SPAN_CHANNELS], description: "Filter by hop channel." },
          status: { type: "string", enum: [...TRACE_SPAN_STATUSES], description: "Filter by span status." },
          sinceMs: nonNegInt,
          untilMs: nonNegInt,
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum trace summaries to return (default 50)." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["traces"],
        properties: {
          traces: { type: "array", items: traceSummarySchema },
        },
      },
    }, (input, context) => list(context, input)),
  ];

  return {
    timeline,
    list,
    capabilities,
  };
}
