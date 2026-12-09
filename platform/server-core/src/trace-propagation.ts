import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { FailureClass, StageTimeClass } from "@open-workspace/core/outcomes-stages";
import type { ExternalRecordReference } from "@open-workspace/core/resource";
import {
  captureInboundTraceHeaders,
  CORRELATION_HEADER,
  createChildTraceparent,
  formatCloudEventsTraceExtensions,
  parseTraceparent,
  sanitizeCorrelationId,
  TRACE_REFS_DRIVERS_EVENTS,
  TRACEPARENT_HEADER,
  type CrossSystemTraceSpan,
  type DeclaredProcessDriver,
  type DriverKind,
  type DriverTargetKind,
  type HandoverState,
  type OutboundTraceContext,
  type StoredExternalRecordReference,
  type TraceSpanChannel,
  type TraceSpanDirection,
  type TraceSpanStatus,
} from "@open-workspace/core/trace-propagation";
import type { Events } from "./events/bus.ts";
import { token } from "./module.ts";

/*
 * Cross-module trace propagation helpers and persistence ports for BP78:
 *   - Y.1 W3C `traceparent` + `X-Open-Workspace-Correlation` propagation & `cross_system_trace_spans` (migration 745)
 *   - Y.4 `ExternalRecordReference` storage (never copies remote payloads) & `outsideRecord` anchor (migration 746)
 *   - Y.5 Declared Process Drivers & Handover Points with atomic once-only handover completion (migration 746)
 */

export interface TraceSpanFilter {
  traceId?: string;
  correlationId?: string;
  decisionId?: string;
  flowRunId?: string;
  incidentId?: string;
  connectionId?: string;
  channel?: TraceSpanChannel;
  direction?: TraceSpanDirection;
  status?: TraceSpanStatus;
  sinceMs?: number;
  untilMs?: number;
  order?: "asc" | "desc";
  limit?: number;
}

export interface ExternalRecordReferenceFilter {
  connectionId?: string;
  recordId?: string;
  field?: string;
  decisionId?: string;
  correlationId?: string;
  limit?: number;
}

export interface DeclaredDriverFilter {
  targetKind?: DriverTargetKind;
  targetId?: string;
  driverKind?: DriverKind;
  handoverState?: HandoverState;
  connectionId?: string;
  limit?: number;
}

export interface CrossSystemTracesStore {
  // Migration 745: cross_system_trace_spans
  putSpan(span: CrossSystemTraceSpan): Promise<void>;
  getSpan(workspaceId: string, id: string): Promise<CrossSystemTraceSpan | undefined>;
  listSpans(workspaceId: string, filter?: TraceSpanFilter): Promise<CrossSystemTraceSpan[]>;

  // Migration 746: external_record_references
  upsertExternalReference(record: StoredExternalRecordReference): Promise<StoredExternalRecordReference>;
  getExternalReference(workspaceId: string, id: string): Promise<StoredExternalRecordReference | undefined>;
  findExternalReference(
    workspaceId: string,
    lookup: { connectionId: string; recordId: string; field?: string },
  ): Promise<StoredExternalRecordReference | undefined>;
  listExternalReferences(
    workspaceId: string,
    filter?: ExternalRecordReferenceFilter,
  ): Promise<StoredExternalRecordReference[]>;

  // Migration 746: declared_process_drivers
  upsertDriver(record: DeclaredProcessDriver): Promise<DeclaredProcessDriver>;
  getDriver(workspaceId: string, id: string): Promise<DeclaredProcessDriver | undefined>;
  findDriverByTarget(
    workspaceId: string,
    targetKind: DriverTargetKind,
    targetId: string,
  ): Promise<DeclaredProcessDriver | undefined>;
  listDrivers(workspaceId: string, filter?: DeclaredDriverFilter): Promise<DeclaredProcessDriver[]>;
  /**
   * Atomically transitions a driver to `completed_reported` strictly ONCE (compare-and-set).
   * Returns `{ transitioned: true, driver }` on the first report and `{ transitioned: false, driver }` on duplicates.
   */
  completeHandoverOnce(
    workspaceId: string,
    id: string,
    completedAt: number,
    receipt?: Record<string, unknown>,
  ): Promise<{ transitioned: boolean; driver: DeclaredProcessDriver | undefined }>;
}

export interface CrossSystemTracesRepository extends CrossSystemTracesStore {
  atomically<T>(work: (store: CrossSystemTracesStore) => Promise<T>): Promise<T>;
}

export const CROSS_SYSTEM_TRACES_REPOSITORY = token<CrossSystemTracesRepository>(
  "workspace.cross-system-traces-repository",
  "persistent storage for cross-system W3C trace spans, payload-free external record references, and declared process drivers (migrations 745-746)",
);

// ---------------------------------------------------------------------------
// Inbound Capture & Outbound Propagation Helpers (Y.1)
// ---------------------------------------------------------------------------

/**
 * Attaches strictly validated inbound `traceparent` and `X-Open-Workspace-Correlation` headers
 * onto an `ExecutionContext`. Malformed or injection-bearing headers are discarded.
 */
export function withInboundTrace(
  context: ExecutionContext,
  headers: Record<string, string | string[] | undefined>,
): ExecutionContext {
  const captured = captureInboundTraceHeaders(headers);
  if (!captured.traceparent && !captured.correlationId) return context;
  return {
    ...context,
    ...(captured.correlationId ? { correlationId: captured.correlationId } : {}),
    ...(captured.traceparent ? { traceparent: captured.traceparent } : {}),
  };
}

export interface PreparedOutboundTrace extends OutboundTraceContext {
  headers: Record<string, string>;
}

/**
 * Resolves the active W3C `traceparent` + `X-Open-Workspace-Correlation` for an outbound hop.
 * By default, NEVER inherits `traceparent` from arbitrary workspace spans matching a caller-supplied
 * `correlationId` (preventing cross-user trace hijacking / `traceId` theft).
 * Repository traceparent inheritance is restricted strictly to trusted internal/system contexts or
 * callers that explicitly pass `allowRepositoryInheritance: true` (e.g. flow worker / callback continuations).
 */
export async function resolveOutboundTrace(
  context: Pick<ExecutionContext, "workspace" | "correlationId" | "traceparent" | "requestId"> & {
    actor?: ExecutionContext["actor"];
  },
  options?: {
    repository?: CrossSystemTracesRepository;
    allowRepositoryInheritance?: boolean;
    flowRunId?: string;
    spanId?: string;
    spanSeed?: string;
  },
): Promise<PreparedOutboundTrace> {
  let parentTraceparent = parseTraceparent(context.traceparent)?.raw;
  const correlationId = sanitizeCorrelationId(context.correlationId)
    ?? sanitizeCorrelationId(context.requestId)
    ?? randomUUID();

  const canInheritFromStore = options?.allowRepositoryInheritance === true || context.actor?.kind === "system";
  if (!parentTraceparent && canInheritFromStore && options?.repository && context.workspace) {
    const existing = options.flowRunId
      ? await options.repository
          .listSpans(context.workspace, { flowRunId: options.flowRunId, limit: 1 })
          .catch(() => [])
      : await options.repository
          .listSpans(context.workspace, { correlationId, limit: 1 })
          .catch(() => []);
    if (existing[0]?.traceparent) {
      parentTraceparent = parseTraceparent(existing[0].traceparent)?.raw;
    }
  }

  const child = createChildTraceparent({
    ...(parentTraceparent ? { traceparent: parentTraceparent } : {}),
    correlationId,
    ...(options?.spanId ? { spanId: options.spanId } : {}),
    ...(options?.spanSeed ? { spanSeed: options.spanSeed } : {}),
  });

  return {
    ...child,
    headers: {
      [TRACEPARENT_HEADER]: child.traceparent,
      [CORRELATION_HEADER]: child.correlationId,
    },
  };
}

/** Synchronous outbound trace helper when no async repository lookup is needed. */
export function prepareOutboundTraceSync(
  context: Pick<ExecutionContext, "correlationId" | "traceparent" | "requestId">,
  options?: { spanId?: string; spanSeed?: string },
): PreparedOutboundTrace {
  const correlationId = sanitizeCorrelationId(context.correlationId)
    ?? sanitizeCorrelationId(context.requestId)
    ?? randomUUID();
  const child = createChildTraceparent({
    ...(context.traceparent ? { traceparent: context.traceparent } : {}),
    correlationId,
    ...(options?.spanId ? { spanId: options.spanId } : {}),
    ...(options?.spanSeed ? { spanSeed: options.spanSeed } : {}),
  });
  return {
    ...child,
    headers: {
      [TRACEPARENT_HEADER]: child.traceparent,
      [CORRELATION_HEADER]: child.correlationId,
    },
  };
}

/** Formats CloudEvents `traceparent` extension for outbound event envelopes and webhook deliveries. */
export function cloudEventsTraceparentFor(input: {
  traceparent?: string;
  correlationId?: string;
  eventId?: string;
}): string {
  return formatCloudEventsTraceExtensions({
    ...(input.traceparent ? { traceparent: input.traceparent } : {}),
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    ...(input.eventId ? { spanSeed: `ce:${input.eventId}` } : {}),
  }).traceparent;
}

export interface RecordSpanInput {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  correlationId: string;
  traceparent: string;
  direction: TraceSpanDirection;
  channel: TraceSpanChannel;
  operationName: string;
  connectionId?: string;
  decisionId?: string;
  flowRunId?: string;
  incidentId?: string;
  stageTimeClass?: StageTimeClass;
  failureClass?: FailureClass;
  status: TraceSpanStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  externalRecord?: ExternalRecordReference;
  sourceResourceType?: string;
  sourceResourceId?: string;
  metadata?: Record<string, unknown>;
  /** Set `false` to skip publishing `automation.trace.spanRecorded` (e.g. to prevent recursive webhook loops). */
  emitEvent?: boolean;
}

/** Records a cross-system trace span and optionally emits `automation.trace.spanRecorded`. */
export async function recordCrossSystemSpan(
  repository: CrossSystemTracesRepository | undefined,
  events: Events | undefined,
  context: ExecutionContext,
  input: RecordSpanInput,
): Promise<CrossSystemTraceSpan | undefined> {
  if (!repository) return undefined;
  const endedAt = input.endedAt ?? input.startedAt;
  const durationMs = input.durationMs ?? Math.max(0, endedAt - input.startedAt);
  const metadata = context.actor.kind !== "system" && input.metadata?.actorId === undefined
    ? { ...(input.metadata ?? {}), actorId: context.actor.id }
    : input.metadata;
  const span: CrossSystemTraceSpan = {
    id: randomUUID(),
    workspaceId: context.workspace,
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
    correlationId: input.correlationId,
    traceparent: input.traceparent,
    direction: input.direction,
    channel: input.channel,
    operationName: input.operationName,
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    ...(input.decisionId ? { decisionId: input.decisionId } : {}),
    ...(input.flowRunId ? { flowRunId: input.flowRunId } : {}),
    ...(input.incidentId ? { incidentId: input.incidentId } : {}),
    ...(input.stageTimeClass ? { stageTimeClass: input.stageTimeClass } : {}),
    ...(input.failureClass ? { failureClass: input.failureClass } : {}),
    status: input.status,
    startedAt: input.startedAt,
    endedAt,
    durationMs,
    ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
    ...(input.sourceResourceType ? { sourceResourceType: input.sourceResourceType } : {}),
    ...(input.sourceResourceId ? { sourceResourceId: input.sourceResourceId } : {}),
    ...(metadata ? { metadata } : {}),
  };

  await repository.putSpan(span);

  if (input.emitEvent !== false && events?.definition(TRACE_REFS_DRIVERS_EVENTS.spanRecorded)) {
    const publishCtx: ExecutionContext = {
      ...context,
      correlationId: span.correlationId,
      traceparent: span.traceparent,
    };
    await events.publish(
      publishCtx,
      TRACE_REFS_DRIVERS_EVENTS.spanRecorded,
      {
        id: span.id,
        traceId: span.traceId,
        spanId: span.spanId,
        correlationId: span.correlationId,
        traceparent: span.traceparent,
        direction: span.direction,
        channel: span.channel,
        operationName: span.operationName,
        status: span.status,
        startedAt: span.startedAt,
        durationMs: span.durationMs ?? 0,
        ...(span.connectionId ? { connectionId: span.connectionId } : {}),
        ...(span.decisionId ? { decisionId: span.decisionId } : {}),
        ...(span.flowRunId ? { flowRunId: span.flowRunId } : {}),
        ...(span.stageTimeClass ? { stageTimeClass: span.stageTimeClass } : {}),
        ...(span.failureClass ? { failureClass: span.failureClass } : {}),
      },
      { subject: span.flowRunId ?? span.decisionId ?? span.id },
    ).catch(() => undefined);
  }

  return span;
}

// ---------------------------------------------------------------------------
// In-Memory Repository Fallback (unit tests without SQLite/PostgreSQL)
// ---------------------------------------------------------------------------

const clone = <T>(v: T): T => structuredClone(v);

export function memoryCrossSystemTraces(): CrossSystemTracesRepository {
  const spans = new Map<string, CrossSystemTraceSpan>();
  const refs = new Map<string, StoredExternalRecordReference>();
  const drivers = new Map<string, DeclaredProcessDriver>();
  const key = (ws: string, id: string) => `${ws}\0${id}`;

  const store: CrossSystemTracesStore = {
    async putSpan(span) {
      const k = key(span.workspaceId, span.id);
      if (spans.has(k)) {
        throw new WorkspaceError("conflict", `Trace span "${span.id}" already exists.`);
      }
      spans.set(k, clone(span));
    },
    async getSpan(workspaceId, id) {
      const found = spans.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listSpans(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 1000));
      return [...spans.values()]
        .filter((s) =>
          s.workspaceId === workspaceId
          && (!filter.traceId || s.traceId === filter.traceId)
          && (!filter.correlationId || s.correlationId === filter.correlationId)
          && (!filter.decisionId || s.decisionId === filter.decisionId)
          && (!filter.flowRunId || s.flowRunId === filter.flowRunId)
          && (!filter.incidentId || s.incidentId === filter.incidentId)
          && (!filter.connectionId || s.connectionId === filter.connectionId)
          && (!filter.channel || s.channel === filter.channel)
          && (!filter.direction || s.direction === filter.direction)
          && (!filter.status || s.status === filter.status)
          && (filter.sinceMs === undefined || s.startedAt >= filter.sinceMs)
          && (filter.untilMs === undefined || s.startedAt <= filter.untilMs),
        )
        .sort((a, b) =>
          filter.order === "desc"
            ? b.startedAt - a.startedAt || b.id.localeCompare(a.id)
            : a.startedAt - b.startedAt || a.id.localeCompare(b.id),
        )
        .slice(0, limit)
        .map(clone);
    },

    async upsertExternalReference(record) {
      // Match existing by ID or by (workspaceId, connectionId, recordId, field)
      const existingById = refs.get(key(record.workspaceId, record.id));
      if (existingById && existingById.connectionId !== record.connectionId) {
        throw new WorkspaceError("forbidden", "Cannot reassign an existing external record reference to a different connection.");
      }
      let existing = existingById;
      if (!existing) {
        for (const item of refs.values()) {
          if (
            item.workspaceId === record.workspaceId
            && item.connectionId === record.connectionId
            && item.recordId === record.recordId
            && (item.field ?? "") === (record.field ?? "")
          ) {
            existing = item;
            break;
          }
        }
      }
      const next: StoredExternalRecordReference = existing
        ? {
            ...existing,
            ...record,
            id: existing.id,
            connectionId: existing.connectionId,
            recordId: existing.recordId,
            ...((record.decisionId ?? existing.decisionId) ? { decisionId: record.decisionId ?? existing.decisionId } : {}),
            ...((record.correlationId ?? existing.correlationId) ? { correlationId: record.correlationId ?? existing.correlationId } : {}),
            createdAt: existing.createdAt,
            createdBy: existing.createdBy,
          }
        : clone(record);
      refs.set(key(next.workspaceId, next.id), clone(next));
      return clone(next);
    },
    async getExternalReference(workspaceId, id) {
      const found = refs.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async findExternalReference(workspaceId, lookup) {
      const targetField = lookup.field?.trim() || undefined;
      let fallback: StoredExternalRecordReference | undefined;
      for (const item of refs.values()) {
        if (
          item.workspaceId !== workspaceId
          || item.connectionId !== lookup.connectionId
          || item.recordId !== lookup.recordId
        ) {
          continue;
        }
        if (targetField !== undefined) {
          if (item.field === targetField) return clone(item);
          if (!item.field && !fallback) fallback = item;
        } else if (!item.field) {
          return clone(item);
        } else if (!fallback) {
          fallback = item;
        }
      }
      return fallback ? clone(fallback) : undefined;
    },
    async listExternalReferences(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 500));
      return [...refs.values()]
        .filter((r) =>
          r.workspaceId === workspaceId
          && (!filter.connectionId || r.connectionId === filter.connectionId)
          && (!filter.recordId || r.recordId === filter.recordId)
          && (filter.field === undefined || r.field === filter.field)
          && (!filter.decisionId || r.decisionId === filter.decisionId)
          && (!filter.correlationId || r.correlationId === filter.correlationId),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },

    async upsertDriver(record) {
      let existing = drivers.get(key(record.workspaceId, record.id));
      if (!existing) {
        for (const item of drivers.values()) {
          if (
            item.workspaceId === record.workspaceId
            && item.targetKind === record.targetKind
            && item.targetId === record.targetId
          ) {
            existing = item;
            break;
          }
        }
      }
      const next: DeclaredProcessDriver = existing
        ? {
            ...existing,
            ...record,
            id: existing.id,
            createdAt: existing.createdAt,
          }
        : clone(record);
      drivers.set(key(next.workspaceId, next.id), clone(next));
      return clone(next);
    },
    async getDriver(workspaceId, id) {
      const found = drivers.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async findDriverByTarget(workspaceId, targetKind, targetId) {
      for (const item of drivers.values()) {
        if (item.workspaceId === workspaceId && item.targetKind === targetKind && item.targetId === targetId) {
          return clone(item);
        }
      }
      return undefined;
    },
    async listDrivers(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 500));
      return [...drivers.values()]
        .filter((d) =>
          d.workspaceId === workspaceId
          && (!filter.targetKind || d.targetKind === filter.targetKind)
          && (!filter.targetId || d.targetId === filter.targetId)
          && (!filter.driverKind || d.driverKind === filter.driverKind)
          && (!filter.handoverState || d.handoverState === filter.handoverState)
          && (!filter.connectionId || d.connectionId === filter.connectionId),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async completeHandoverOnce(workspaceId, id, completedAt, receipt) {
      const existing = drivers.get(key(workspaceId, id));
      if (!existing) return { transitioned: false, driver: undefined };
      if (existing.handoverState === "completed_reported") {
        return { transitioned: false, driver: clone(existing) };
      }
      const updated: DeclaredProcessDriver = {
        ...existing,
        handoverState: "completed_reported",
        completedAt,
        ...(receipt !== undefined ? { completionReceipt: clone(receipt) } : {}),
        updatedAt: completedAt,
      };
      drivers.set(key(workspaceId, id), clone(updated));
      return { transitioned: true, driver: clone(updated) };
    },
  };

  return {
    ...store,
    atomically: (work) => work(store),
  };
}
