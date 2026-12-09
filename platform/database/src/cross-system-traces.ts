import { WorkspaceError } from "@open-workspace/core/errors";
import type { FailureClass, StageTimeClass } from "@open-workspace/core/outcomes-stages";
import type { ExternalRecordReference } from "@open-workspace/core/resource";
import type {
  CrossSystemTraceSpan,
  DeclaredProcessDriver,
  DriverKind,
  DriverRetryPolicy,
  DriverTargetKind,
  HandoverPointSpec,
  HandoverState,
  StoredExternalRecordReference,
  TraceSpanChannel,
  TraceSpanDirection,
  TraceSpanStatus,
} from "@open-workspace/core/trace-propagation";
import type { CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import { repositoryOf as pgRepoOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepoOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP78: Distributed Trace Spans (Y.1), Payload-Free External Record References (Y.4),
 * and Declared Process Drivers & Handover Points (Y.5)
 * (migrations 745-746, strictly additive, paired SQLite & PostgreSQL).
 * Every table carries ON DELETE CASCADE from `workspaces(id)`.
 */

const migration745 = (big: string) => `
  CREATE TABLE cross_system_trace_spans (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    trace_id TEXT NOT NULL,
    span_id TEXT NOT NULL,
    parent_span_id TEXT,
    correlation_id TEXT NOT NULL,
    traceparent TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'internal')),
    channel TEXT NOT NULL CHECK (channel IN ('http', 'mcp', 'a2a', 'cloudevents', 'webhook', 'flow', 'decision', 'incident')),
    operation_name TEXT NOT NULL,
    connection_id TEXT,
    decision_id TEXT,
    flow_run_id TEXT,
    incident_id TEXT,
    stage_time_class TEXT CHECK (stage_time_class IS NULL OR stage_time_class IN (
      'model_processing',
      'outside_call',
      'waiting_for_person',
      'waiting_for_approval',
      'waiting_for_outside_system',
      'queued'
    )),
    failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN (
      'model_output_invalid',
      'outside_error',
      'refused_by_policy',
      'declined_by_person',
      'expired_waiting',
      'unknown'
    )),
    status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'pending')),
    started_at ${big} NOT NULL,
    ended_at ${big},
    duration_ms ${big} CHECK (duration_ms IS NULL OR duration_ms >= 0),
    external_record_json TEXT,
    source_resource_type TEXT,
    source_resource_id TEXT,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX cross_system_trace_spans_trace ON cross_system_trace_spans (workspace_id, trace_id, started_at ASC);
  CREATE INDEX cross_system_trace_spans_correlation ON cross_system_trace_spans (workspace_id, correlation_id, started_at ASC);
  CREATE INDEX cross_system_trace_spans_decision ON cross_system_trace_spans (workspace_id, decision_id, started_at ASC);
  CREATE INDEX cross_system_trace_spans_flow_run ON cross_system_trace_spans (workspace_id, flow_run_id, started_at ASC);
  CREATE INDEX cross_system_trace_spans_incident ON cross_system_trace_spans (workspace_id, incident_id, started_at ASC);
`;

const migration746 = (big: string) => `
  CREATE TABLE external_record_references (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    system_name TEXT NOT NULL,
    record_type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    display_label TEXT NOT NULL,
    field TEXT,
    href TEXT,
    last_seen_status TEXT,
    last_seen_at TEXT,
    decision_id TEXT,
    correlation_id TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX external_record_references_conn_rec ON external_record_references (workspace_id, connection_id, record_id);
  CREATE INDEX external_record_references_decision ON external_record_references (workspace_id, decision_id, updated_at DESC);
  CREATE INDEX external_record_references_correlation ON external_record_references (workspace_id, correlation_id, updated_at DESC);

  CREATE TABLE declared_process_drivers (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('flow', 'subflow', 'decision_action')),
    target_id TEXT NOT NULL,
    driver_kind TEXT NOT NULL CHECK (driver_kind IN ('workspace', 'outside_system')),
    driver_system_name TEXT,
    connection_id TEXT,
    start_handover_json TEXT,
    end_handover_json TEXT,
    retry_policy_json TEXT,
    handover_state TEXT NOT NULL CHECK (handover_state IN ('idle', 'running', 'completed_reported', 'failed')),
    completed_at ${big},
    completion_receipt_json TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, target_kind, target_id)
  );
  CREATE INDEX declared_process_drivers_target ON declared_process_drivers (workspace_id, target_kind, target_id);
  CREATE INDEX declared_process_drivers_kind ON declared_process_drivers (workspace_id, driver_kind, updated_at DESC);
`;

export const crossSystemTraceMigrations: readonly Migration[] = [
  {
    id: 745,
    name: "cross_system_trace_spans_bp78",
    sqlite: migration745("INTEGER"),
    postgres: migration745("BIGINT"),
  },
  {
    id: 746,
    name: "external_record_references_and_drivers_bp78",
    sqlite: migration746("INTEGER"),
    postgres: migration746("BIGINT"),
  },
];

export const crossSystemTraceTables = [
  "cross_system_trace_spans",
  "external_record_references",
  "declared_process_drivers",
] as const;

// ---------------------------------------------------------------------------
// Row Types & Mappers
// ---------------------------------------------------------------------------

interface TraceSpanRow {
  id: string;
  workspace_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  correlation_id: string;
  traceparent: string;
  direction: string;
  channel: string;
  operation_name: string;
  connection_id: string | null;
  decision_id: string | null;
  flow_run_id: string | null;
  incident_id: string | null;
  stage_time_class: string | null;
  failure_class: string | null;
  status: string;
  started_at: number | string;
  ended_at: number | string | null;
  duration_ms: number | string | null;
  external_record_json: string | null;
  source_resource_type: string | null;
  source_resource_id: string | null;
  metadata_json: string | null;
}

interface ExternalRefRow {
  id: string;
  workspace_id: string;
  connection_id: string;
  system_name: string;
  record_type: string;
  record_id: string;
  display_label: string;
  field: string | null;
  href: string | null;
  last_seen_status: string | null;
  last_seen_at: string | null;
  decision_id: string | null;
  correlation_id: string | null;
  created_at: number | string;
  updated_at: number | string;
  created_by: string;
}

interface DeclaredDriverRow {
  id: string;
  workspace_id: string;
  target_kind: string;
  target_id: string;
  driver_kind: string;
  driver_system_name: string | null;
  connection_id: string | null;
  start_handover_json: string | null;
  end_handover_json: string | null;
  retry_policy_json: string | null;
  handover_state: string;
  completed_at: number | string | null;
  completion_receipt_json: string | null;
  created_at: number | string;
  updated_at: number | string;
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function spanFromRow(row: TraceSpanRow): CrossSystemTraceSpan {
  const externalRecord = parseJson<ExternalRecordReference>(row.external_record_json);
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    traceId: row.trace_id,
    spanId: row.span_id,
    ...(row.parent_span_id ? { parentSpanId: row.parent_span_id } : {}),
    correlationId: row.correlation_id,
    traceparent: row.traceparent,
    direction: row.direction as TraceSpanDirection,
    channel: row.channel as TraceSpanChannel,
    operationName: row.operation_name,
    ...(row.connection_id ? { connectionId: row.connection_id } : {}),
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.flow_run_id ? { flowRunId: row.flow_run_id } : {}),
    ...(row.incident_id ? { incidentId: row.incident_id } : {}),
    ...(row.stage_time_class ? { stageTimeClass: row.stage_time_class as StageTimeClass } : {}),
    ...(row.failure_class ? { failureClass: row.failure_class as FailureClass } : {}),
    status: row.status as TraceSpanStatus,
    startedAt: Number(row.started_at),
    ...(row.ended_at !== null && row.ended_at !== undefined ? { endedAt: Number(row.ended_at) } : {}),
    ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
    ...(externalRecord ? { externalRecord } : {}),
    ...(row.source_resource_type ? { sourceResourceType: row.source_resource_type } : {}),
    ...(row.source_resource_id ? { sourceResourceId: row.source_resource_id } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function spanValues(s: CrossSystemTraceSpan): unknown[] {
  return [
    s.id,
    s.workspaceId,
    s.traceId,
    s.spanId,
    s.parentSpanId ?? null,
    s.correlationId,
    s.traceparent,
    s.direction,
    s.channel,
    s.operationName,
    s.connectionId ?? null,
    s.decisionId ?? null,
    s.flowRunId ?? null,
    s.incidentId ?? null,
    s.stageTimeClass ?? null,
    s.failureClass ?? null,
    s.status,
    s.startedAt,
    s.endedAt ?? null,
    s.durationMs ?? null,
    s.externalRecord ? JSON.stringify(s.externalRecord) : null,
    s.sourceResourceType ?? null,
    s.sourceResourceId ?? null,
    s.metadata ? JSON.stringify(s.metadata) : null,
  ];
}

function refFromRow(row: ExternalRefRow): StoredExternalRecordReference {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    connectionId: row.connection_id,
    systemName: row.system_name,
    recordType: row.record_type,
    recordId: row.record_id,
    displayLabel: row.display_label,
    ...(row.field ? { field: row.field } : {}),
    ...(row.href ? { href: row.href } : {}),
    ...(row.last_seen_status ? { lastSeenStatus: row.last_seen_status } : {}),
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    createdBy: row.created_by,
  };
}

function refValues(r: StoredExternalRecordReference): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.connectionId,
    r.systemName,
    r.recordType,
    r.recordId,
    r.displayLabel,
    r.field ?? null,
    r.href ?? null,
    r.lastSeenStatus ?? null,
    r.lastSeenAt ?? null,
    r.decisionId ?? null,
    r.correlationId ?? null,
    r.createdAt,
    r.updatedAt,
    r.createdBy,
  ];
}

function driverFromRow(row: DeclaredDriverRow): DeclaredProcessDriver {
  const startHandover = parseJson<HandoverPointSpec>(row.start_handover_json);
  const endHandover = parseJson<HandoverPointSpec>(row.end_handover_json);
  const retryPolicy = parseJson<DriverRetryPolicy>(row.retry_policy_json);
  const completionReceipt = parseJson<Record<string, unknown>>(row.completion_receipt_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    targetKind: row.target_kind as DriverTargetKind,
    targetId: row.target_id,
    driverKind: row.driver_kind as DriverKind,
    ...(row.driver_system_name ? { driverSystemName: row.driver_system_name } : {}),
    ...(row.connection_id ? { connectionId: row.connection_id } : {}),
    ...(startHandover ? { startHandover } : {}),
    ...(endHandover ? { endHandover } : {}),
    ...(retryPolicy ? { retryPolicy } : {}),
    handoverState: row.handover_state as HandoverState,
    ...(row.completed_at !== null && row.completed_at !== undefined ? { completedAt: Number(row.completed_at) } : {}),
    ...(completionReceipt ? { completionReceipt } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function driverValues(d: DeclaredProcessDriver): unknown[] {
  return [
    d.id,
    d.workspaceId,
    d.targetKind,
    d.targetId,
    d.driverKind,
    d.driverSystemName ?? null,
    d.connectionId ?? null,
    d.startHandover ? JSON.stringify(d.startHandover) : null,
    d.endHandover ? JSON.stringify(d.endHandover) : null,
    d.retryPolicy ? JSON.stringify(d.retryPolicy) : null,
    d.handoverState,
    d.completedAt ?? null,
    d.completionReceipt ? JSON.stringify(d.completionReceipt) : null,
    d.createdAt,
    d.updatedAt,
  ];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === "23505") return true;
  if (typeof e.code === "string" && /SQLITE_CONSTRAINT/i.test(e.code)) return true;
  if (typeof e.message === "string" && /duplicate key value violates unique constraint|UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(e.message)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// SQLite Repository
// ---------------------------------------------------------------------------

export function sqliteCrossSystemTraces(database: SqliteDatabase): CrossSystemTracesRepository {
  const sql = (text: string) => database.prepare(text);

  const insertSpan = sql(`INSERT INTO cross_system_trace_spans (
      id, workspace_id, trace_id, span_id, parent_span_id, correlation_id, traceparent,
      direction, channel, operation_name, connection_id, decision_id, flow_run_id, incident_id,
      stage_time_class, failure_class, status, started_at, ended_at, duration_ms,
      external_record_json, source_resource_type, source_resource_id, metadata_json
    ) VALUES (${marks(24)})`);
  const getSpan = sql("SELECT * FROM cross_system_trace_spans WHERE workspace_id = ? AND id = ?");

  const insertRef = sql(`INSERT INTO external_record_references (
      id, workspace_id, connection_id, system_name, record_type, record_id, display_label,
      field, href, last_seen_status, last_seen_at, decision_id, correlation_id,
      created_at, updated_at, created_by
    ) VALUES (${marks(16)})`);
  const updateRef = sql(`UPDATE external_record_references
    SET system_name = ?, record_type = ?, display_label = ?, field = ?, href = ?,
        last_seen_status = ?, last_seen_at = ?, decision_id = ?, correlation_id = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ?`);
  const getRef = sql("SELECT * FROM external_record_references WHERE workspace_id = ? AND id = ?");
  const findRefExact = sql(`SELECT * FROM external_record_references
    WHERE workspace_id = ? AND connection_id = ? AND record_id = ? AND COALESCE(field, '') = ?
    ORDER BY updated_at DESC, id ASC LIMIT 1`);
  const findRefAny = sql(`SELECT * FROM external_record_references
    WHERE workspace_id = ? AND connection_id = ? AND record_id = ?
    ORDER BY CASE WHEN field IS NULL THEN 0 ELSE 1 END, updated_at DESC, id ASC LIMIT 1`);

  const insertDriver = sql(`INSERT INTO declared_process_drivers (
      id, workspace_id, target_kind, target_id, driver_kind, driver_system_name, connection_id,
      start_handover_json, end_handover_json, retry_policy_json, handover_state,
      completed_at, completion_receipt_json, created_at, updated_at
    ) VALUES (${marks(15)})`);
  const updateDriver = sql(`UPDATE declared_process_drivers
    SET driver_kind = ?, driver_system_name = ?, connection_id = ?,
        start_handover_json = ?, end_handover_json = ?, retry_policy_json = ?,
        handover_state = ?, completed_at = ?, completion_receipt_json = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ?`);
  const getDriver = sql("SELECT * FROM declared_process_drivers WHERE workspace_id = ? AND id = ?");
  const findDriver = sql("SELECT * FROM declared_process_drivers WHERE workspace_id = ? AND target_kind = ? AND target_id = ?");
  const completeDriverOnce = sql(`UPDATE declared_process_drivers
    SET handover_state = 'completed_reported',
        completed_at = ?,
        completion_receipt_json = COALESCE(?, completion_receipt_json),
        updated_at = ?
    WHERE workspace_id = ? AND id = ? AND handover_state <> 'completed_reported'`);

  return sqliteRepoOf<CrossSystemTracesRepository>(database, {
    putSpan(span) {
      try {
        insertSpan.run(...spanValues(span));
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new WorkspaceError("conflict", `Trace span "${span.id}" already exists.`);
        }
        throw err;
      }
    },
    getSpan(workspaceId, id) {
      const row = getSpan.get(workspaceId, id) as TraceSpanRow | undefined;
      return row ? spanFromRow(row) : undefined;
    },
    listSpans(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.traceId) { where.push("trace_id = ?"); params.push(filter.traceId); }
      if (filter.correlationId) { where.push("correlation_id = ?"); params.push(filter.correlationId); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.flowRunId) { where.push("flow_run_id = ?"); params.push(filter.flowRunId); }
      if (filter.incidentId) { where.push("incident_id = ?"); params.push(filter.incidentId); }
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.channel) { where.push("channel = ?"); params.push(filter.channel); }
      if (filter.direction) { where.push("direction = ?"); params.push(filter.direction); }
      if (filter.status) { where.push("status = ?"); params.push(filter.status); }
      if (filter.sinceMs !== undefined) { where.push("started_at >= ?"); params.push(filter.sinceMs); }
      if (filter.untilMs !== undefined) { where.push("started_at <= ?"); params.push(filter.untilMs); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      const rows = database.prepare(
        `SELECT * FROM cross_system_trace_spans WHERE ${where.join(" AND ")} ORDER BY started_at ASC, id ASC LIMIT ?`,
      ).all(...params) as TraceSpanRow[];
      return rows.map(spanFromRow);
    },

    upsertExternalReference(record) {
      const existingById = getRef.get(record.workspaceId, record.id) as ExternalRefRow | undefined;
      const existing = existingById
        ?? (findRefExact.get(record.workspaceId, record.connectionId, record.recordId, record.field ?? "") as ExternalRefRow | undefined);
      if (existing) {
        updateRef.run(
          record.systemName,
          record.recordType,
          record.displayLabel,
          record.field ?? null,
          record.href ?? null,
          record.lastSeenStatus ?? null,
          record.lastSeenAt ?? null,
          record.decisionId ?? existing.decision_id ?? null,
          record.correlationId ?? existing.correlation_id ?? null,
          record.updatedAt,
          record.workspaceId,
          existing.id,
        );
        return refFromRow(getRef.get(record.workspaceId, existing.id) as ExternalRefRow);
      }
      insertRef.run(...refValues(record));
      return refFromRow(getRef.get(record.workspaceId, record.id) as ExternalRefRow);
    },
    getExternalReference(workspaceId, id) {
      const row = getRef.get(workspaceId, id) as ExternalRefRow | undefined;
      return row ? refFromRow(row) : undefined;
    },
    findExternalReference(workspaceId, lookup) {
      const field = lookup.field?.trim() ?? "";
      const exact = findRefExact.get(workspaceId, lookup.connectionId, lookup.recordId, field) as ExternalRefRow | undefined;
      if (exact) return refFromRow(exact);
      const any = findRefAny.get(workspaceId, lookup.connectionId, lookup.recordId) as ExternalRefRow | undefined;
      return any ? refFromRow(any) : undefined;
    },
    listExternalReferences(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.recordId) { where.push("record_id = ?"); params.push(filter.recordId); }
      if (filter.field !== undefined) { where.push("field = ?"); params.push(filter.field); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.correlationId) { where.push("correlation_id = ?"); params.push(filter.correlationId); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      const rows = database.prepare(
        `SELECT * FROM external_record_references WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC LIMIT ?`,
      ).all(...params) as ExternalRefRow[];
      return rows.map(refFromRow);
    },

    upsertDriver(record) {
      const existing = (getDriver.get(record.workspaceId, record.id) as DeclaredDriverRow | undefined)
        ?? (findDriver.get(record.workspaceId, record.targetKind, record.targetId) as DeclaredDriverRow | undefined);
      if (existing) {
        updateDriver.run(
          record.driverKind,
          record.driverSystemName ?? null,
          record.connectionId ?? null,
          record.startHandover ? JSON.stringify(record.startHandover) : null,
          record.endHandover ? JSON.stringify(record.endHandover) : null,
          record.retryPolicy ? JSON.stringify(record.retryPolicy) : null,
          record.handoverState,
          record.completedAt ?? null,
          record.completionReceipt ? JSON.stringify(record.completionReceipt) : null,
          record.updatedAt,
          record.workspaceId,
          existing.id,
        );
        return driverFromRow(getDriver.get(record.workspaceId, existing.id) as DeclaredDriverRow);
      }
      insertDriver.run(...driverValues(record));
      return driverFromRow(getDriver.get(record.workspaceId, record.id) as DeclaredDriverRow);
    },
    getDriver(workspaceId, id) {
      const row = getDriver.get(workspaceId, id) as DeclaredDriverRow | undefined;
      return row ? driverFromRow(row) : undefined;
    },
    findDriverByTarget(workspaceId, targetKind, targetId) {
      const row = findDriver.get(workspaceId, targetKind, targetId) as DeclaredDriverRow | undefined;
      return row ? driverFromRow(row) : undefined;
    },
    listDrivers(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.targetKind) { where.push("target_kind = ?"); params.push(filter.targetKind); }
      if (filter.targetId) { where.push("target_id = ?"); params.push(filter.targetId); }
      if (filter.driverKind) { where.push("driver_kind = ?"); params.push(filter.driverKind); }
      if (filter.handoverState) { where.push("handover_state = ?"); params.push(filter.handoverState); }
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      const rows = database.prepare(
        `SELECT * FROM declared_process_drivers WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC LIMIT ?`,
      ).all(...params) as DeclaredDriverRow[];
      return rows.map(driverFromRow);
    },
    completeHandoverOnce(workspaceId, id, completedAt, receipt) {
      const res = completeDriverOnce.run(
        completedAt,
        receipt !== undefined ? JSON.stringify(receipt) : null,
        completedAt,
        workspaceId,
        id,
      );
      const row = getDriver.get(workspaceId, id) as DeclaredDriverRow | undefined;
      return {
        transitioned: Number(res.changes ?? 0) > 0,
        driver: row ? driverFromRow(row) : undefined,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// PostgreSQL Repository
// ---------------------------------------------------------------------------

export function postgresCrossSystemTraces(database: PostgresDatabase): CrossSystemTracesRepository {
  return pgRepoOf<CrossSystemTracesRepository>(database, {
    putSpan: async (on, span) => {
      try {
        await on.query(`INSERT INTO cross_system_trace_spans (
            id, workspace_id, trace_id, span_id, parent_span_id, correlation_id, traceparent,
            direction, channel, operation_name, connection_id, decision_id, flow_run_id, incident_id,
            stage_time_class, failure_class, status, started_at, ended_at, duration_ms,
            external_record_json, source_resource_type, source_resource_id, metadata_json
          ) VALUES (${ph(24)})`, spanValues(span));
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new WorkspaceError("conflict", `Trace span "${span.id}" already exists.`);
        }
        throw err;
      }
    },
    getSpan: async (on, workspaceId, id) => {
      const row = (await on.query<TraceSpanRow>(
        "SELECT * FROM cross_system_trace_spans WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? spanFromRow(row) : undefined;
    },
    listSpans: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.traceId) { params.push(filter.traceId); where.push(`trace_id = $${params.length}`); }
      if (filter.correlationId) { params.push(filter.correlationId); where.push(`correlation_id = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.flowRunId) { params.push(filter.flowRunId); where.push(`flow_run_id = $${params.length}`); }
      if (filter.incidentId) { params.push(filter.incidentId); where.push(`incident_id = $${params.length}`); }
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.channel) { params.push(filter.channel); where.push(`channel = $${params.length}`); }
      if (filter.direction) { params.push(filter.direction); where.push(`direction = $${params.length}`); }
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      if (filter.sinceMs !== undefined) { params.push(filter.sinceMs); where.push(`started_at >= $${params.length}`); }
      if (filter.untilMs !== undefined) { params.push(filter.untilMs); where.push(`started_at <= $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      return (await on.query<TraceSpanRow>(
        `SELECT * FROM cross_system_trace_spans WHERE ${where.join(" AND ")} ORDER BY started_at ASC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(spanFromRow);
    },

    upsertExternalReference: async (on, record) => {
      const byId = (await on.query<ExternalRefRow>(
        "SELECT * FROM external_record_references WHERE workspace_id = $1 AND id = $2",
        [record.workspaceId, record.id],
      )).rows[0];
      const existing = byId ?? (await on.query<ExternalRefRow>(
        `SELECT * FROM external_record_references
         WHERE workspace_id = $1 AND connection_id = $2 AND record_id = $3 AND COALESCE(field, '') = $4
         ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT 1`,
        [record.workspaceId, record.connectionId, record.recordId, record.field ?? ""],
      )).rows[0];
      if (existing) {
        const updated = (await on.query<ExternalRefRow>(
          `UPDATE external_record_references
           SET system_name = $1, record_type = $2, display_label = $3, field = $4, href = $5,
               last_seen_status = $6, last_seen_at = $7, decision_id = $8, correlation_id = $9, updated_at = $10
           WHERE workspace_id = $11 AND id = $12
           RETURNING *`,
          [
            record.systemName,
            record.recordType,
            record.displayLabel,
            record.field ?? null,
            record.href ?? null,
            record.lastSeenStatus ?? null,
            record.lastSeenAt ?? null,
            record.decisionId ?? existing.decision_id ?? null,
            record.correlationId ?? existing.correlation_id ?? null,
            record.updatedAt,
            record.workspaceId,
            existing.id,
          ],
        )).rows[0];
        return refFromRow(updated);
      }
      const inserted = (await on.query<ExternalRefRow>(
        `INSERT INTO external_record_references (
           id, workspace_id, connection_id, system_name, record_type, record_id, display_label,
           field, href, last_seen_status, last_seen_at, decision_id, correlation_id,
           created_at, updated_at, created_by
         ) VALUES (${ph(16)}) RETURNING *`,
        refValues(record),
      )).rows[0];
      return refFromRow(inserted);
    },
    getExternalReference: async (on, workspaceId, id) => {
      const row = (await on.query<ExternalRefRow>(
        "SELECT * FROM external_record_references WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? refFromRow(row) : undefined;
    },
    findExternalReference: async (on, workspaceId, lookup) => {
      const field = lookup.field?.trim() ?? "";
      const exact = (await on.query<ExternalRefRow>(
        `SELECT * FROM external_record_references
         WHERE workspace_id = $1 AND connection_id = $2 AND record_id = $3 AND COALESCE(field, '') = $4
         ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT 1`,
        [workspaceId, lookup.connectionId, lookup.recordId, field],
      )).rows[0];
      if (exact) return refFromRow(exact);
      const any = (await on.query<ExternalRefRow>(
        `SELECT * FROM external_record_references
         WHERE workspace_id = $1 AND connection_id = $2 AND record_id = $3
         ORDER BY CASE WHEN field IS NULL THEN 0 ELSE 1 END, updated_at DESC, id COLLATE "C" ASC LIMIT 1`,
        [workspaceId, lookup.connectionId, lookup.recordId],
      )).rows[0];
      return any ? refFromRow(any) : undefined;
    },
    listExternalReferences: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.recordId) { params.push(filter.recordId); where.push(`record_id = $${params.length}`); }
      if (filter.field !== undefined) { params.push(filter.field); where.push(`field = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.correlationId) { params.push(filter.correlationId); where.push(`correlation_id = $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      return (await on.query<ExternalRefRow>(
        `SELECT * FROM external_record_references WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(refFromRow);
    },

    upsertDriver: async (on, record) => {
      const byId = (await on.query<DeclaredDriverRow>(
        "SELECT * FROM declared_process_drivers WHERE workspace_id = $1 AND id = $2",
        [record.workspaceId, record.id],
      )).rows[0];
      const existing = byId ?? (await on.query<DeclaredDriverRow>(
        "SELECT * FROM declared_process_drivers WHERE workspace_id = $1 AND target_kind = $2 AND target_id = $3",
        [record.workspaceId, record.targetKind, record.targetId],
      )).rows[0];
      if (existing) {
        const updated = (await on.query<DeclaredDriverRow>(
          `UPDATE declared_process_drivers
           SET driver_kind = $1, driver_system_name = $2, connection_id = $3,
               start_handover_json = $4, end_handover_json = $5, retry_policy_json = $6,
               handover_state = $7, completed_at = $8, completion_receipt_json = $9, updated_at = $10
           WHERE workspace_id = $11 AND id = $12
           RETURNING *`,
          [
            record.driverKind,
            record.driverSystemName ?? null,
            record.connectionId ?? null,
            record.startHandover ? JSON.stringify(record.startHandover) : null,
            record.endHandover ? JSON.stringify(record.endHandover) : null,
            record.retryPolicy ? JSON.stringify(record.retryPolicy) : null,
            record.handoverState,
            record.completedAt ?? null,
            record.completionReceipt ? JSON.stringify(record.completionReceipt) : null,
            record.updatedAt,
            record.workspaceId,
            existing.id,
          ],
        )).rows[0];
        return driverFromRow(updated);
      }
      const inserted = (await on.query<DeclaredDriverRow>(
        `INSERT INTO declared_process_drivers (
           id, workspace_id, target_kind, target_id, driver_kind, driver_system_name, connection_id,
           start_handover_json, end_handover_json, retry_policy_json, handover_state,
           completed_at, completion_receipt_json, created_at, updated_at
         ) VALUES (${ph(15)}) RETURNING *`,
        driverValues(record),
      )).rows[0];
      return driverFromRow(inserted);
    },
    getDriver: async (on, workspaceId, id) => {
      const row = (await on.query<DeclaredDriverRow>(
        "SELECT * FROM declared_process_drivers WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? driverFromRow(row) : undefined;
    },
    findDriverByTarget: async (on, workspaceId, targetKind, targetId) => {
      const row = (await on.query<DeclaredDriverRow>(
        "SELECT * FROM declared_process_drivers WHERE workspace_id = $1 AND target_kind = $2 AND target_id = $3",
        [workspaceId, targetKind, targetId],
      )).rows[0];
      return row ? driverFromRow(row) : undefined;
    },
    listDrivers: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.targetKind) { params.push(filter.targetKind); where.push(`target_kind = $${params.length}`); }
      if (filter.targetId) { params.push(filter.targetId); where.push(`target_id = $${params.length}`); }
      if (filter.driverKind) { params.push(filter.driverKind); where.push(`driver_kind = $${params.length}`); }
      if (filter.handoverState) { params.push(filter.handoverState); where.push(`handover_state = $${params.length}`); }
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      return (await on.query<DeclaredDriverRow>(
        `SELECT * FROM declared_process_drivers WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(driverFromRow);
    },
    completeHandoverOnce: async (on, workspaceId, id, completedAt, receipt) => {
      const res = await on.query(
        `UPDATE declared_process_drivers
         SET handover_state = 'completed_reported',
             completed_at = $1,
             completion_receipt_json = COALESCE($2, completion_receipt_json),
             updated_at = $1
         WHERE workspace_id = $3 AND id = $4 AND handover_state <> 'completed_reported'`,
        [completedAt, receipt !== undefined ? JSON.stringify(receipt) : null, workspaceId, id],
      );
      const row = (await on.query<DeclaredDriverRow>(
        "SELECT * FROM declared_process_drivers WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return {
        transitioned: (res.rowCount ?? 0) > 0,
        driver: row ? driverFromRow(row) : undefined,
      };
    },
  });
}
