import { WorkspaceError } from "@open-workspace/core/errors";
import type { GradedOutcomeState } from "@open-workspace/core/outcomes-stages";
import {
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_OPEN_DURATION_MS,
  type BreakerState,
  type CredentialIssueKind,
  type OutsideAgentChannel,
  type OutsideAgentFeedbackVerdict,
  type OutsideAgentStatus,
  type OutsideAgentTelemetryLabel,
  type OutsideAgentTelemetryRecord,
  type OutsideBreakerHeldRun,
  type OutsideConnectionHealth,
  type OutsideContact,
} from "@open-workspace/core/outside-health-telemetry";
import {
  defaultOutsideConnectionHealth,
  type ConfigureStewardInput,
  type OutsideHealthTelemetryRepository,
  type RecordObservationAtomicInput,
  type RecordObservationAtomicResult,
} from "@open-workspace/server-core/outside-health-telemetry";
import { repositoryOf as pgRepoOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepoOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP79 (Part Y.6 & Y.7): Outside Connection Health, Per-Connection Circuit Breakers,
 * Held Flow Runs, and Optional OpenTelemetry GenAI Telemetry for Outside Agents
 * (migrations 805–806, strictly additive, paired SQLite & PostgreSQL).
 * Every table carries ON DELETE CASCADE from `workspaces(id)`.
 */

const migration805 = (big: "INTEGER" | "BIGINT") => `
  CREATE TABLE outside_connection_health (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    breaker_state TEXT NOT NULL DEFAULT 'closed' CHECK (breaker_state IN ('closed', 'open', 'half_open')),
    failure_threshold INTEGER NOT NULL DEFAULT 5 CHECK (failure_threshold >= 1),
    open_duration_ms ${big} NOT NULL DEFAULT 60000 CHECK (open_duration_ms >= 100),
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    rolling_success_count INTEGER NOT NULL DEFAULT 0 CHECK (rolling_success_count >= 0),
    rolling_error_count INTEGER NOT NULL DEFAULT 0 CHECK (rolling_error_count >= 0),
    rolling_latency_sum_ms ${big} NOT NULL DEFAULT 0 CHECK (rolling_latency_sum_ms >= 0),
    rolling_latency_count INTEGER NOT NULL DEFAULT 0 CHECK (rolling_latency_count >= 0),
    credential_issue_kind TEXT NOT NULL DEFAULT 'none' CHECK (credential_issue_kind IN ('none', 'refused_signin', 'oauth_refresh_error', 'aging_key')),
    credential_issue_at ${big},
    overdue_callback_count INTEGER NOT NULL DEFAULT 0 CHECK (overdue_callback_count >= 0),
    sync_lag_ms ${big} CHECK (sync_lag_ms IS NULL OR sync_lag_ms >= 0),
    steward_user_ids_json TEXT NOT NULL DEFAULT '[]',
    steward_group_ids_json TEXT NOT NULL DEFAULT '[]',
    outside_contact_name TEXT,
    outside_contact_email TEXT,
    outside_contact_note TEXT,
    active_incident_id TEXT,
    opened_at ${big},
    next_probe_at ${big},
    last_error TEXT,
    last_checked_at ${big},
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, connection_id)
  );
  CREATE INDEX idx_outside_connection_health_state ON outside_connection_health (workspace_id, breaker_state, updated_at DESC);

  CREATE TABLE outside_breaker_held_runs (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    flow_run_id TEXT NOT NULL,
    task_id TEXT,
    reason TEXT NOT NULL,
    held_at ${big} NOT NULL,
    resumed_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_outside_breaker_held_runs_conn ON outside_breaker_held_runs (workspace_id, connection_id, resumed_at, held_at ASC);
  CREATE INDEX idx_outside_breaker_held_runs_run ON outside_breaker_held_runs (workspace_id, flow_run_id, held_at DESC);
`;

const migration806 = (big: "INTEGER" | "BIGINT", real: "REAL" | "DOUBLE PRECISION") => `
  CREATE TABLE outside_agent_telemetry (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    grant_id TEXT,
    actor_user_id TEXT,
    decision_id TEXT,
    correlation_id TEXT,
    channel TEXT NOT NULL CHECK (channel IN ('mcp', 'a2a', 'http')),
    operation_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'refused')),
    graded_outcome TEXT CHECK (graded_outcome IS NULL OR graded_outcome IN ('sent', 'accepted', 'stored', 'completed_in_business_terms', 'unknown')),
    feedback_verdict TEXT CHECK (feedback_verdict IS NULL OR feedback_verdict IN ('positive', 'negative', 'neutral')),
    telemetry_present INTEGER NOT NULL DEFAULT 0 CHECK (telemetry_present IN (0, 1)),
    telemetry_label TEXT NOT NULL DEFAULT 'no internal telemetry' CHECK (telemetry_label IN ('otel_genai', 'no internal telemetry')),
    gen_ai_system TEXT,
    gen_ai_request_model TEXT,
    gen_ai_input_tokens ${big} CHECK (gen_ai_input_tokens IS NULL OR gen_ai_input_tokens >= 0),
    gen_ai_output_tokens ${big} CHECK (gen_ai_output_tokens IS NULL OR gen_ai_output_tokens >= 0),
    gen_ai_cost_usd ${real} CHECK (gen_ai_cost_usd IS NULL OR gen_ai_cost_usd >= 0),
    duration_ms ${big} CHECK (duration_ms IS NULL OR duration_ms >= 0),
    recorded_at ${big} NOT NULL,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_outside_agent_telemetry_agent ON outside_agent_telemetry (workspace_id, agent_id, recorded_at DESC);
  CREATE INDEX idx_outside_agent_telemetry_corr ON outside_agent_telemetry (workspace_id, correlation_id, recorded_at DESC);
  CREATE INDEX idx_outside_agent_telemetry_decision ON outside_agent_telemetry (workspace_id, decision_id, recorded_at DESC);
`;

export const outsideHealthTelemetryMigrations: readonly Migration[] = [
  {
    id: 805,
    name: "outside_connection_health_and_breaker_held_runs_bp79",
    sqlite: migration805("INTEGER"),
    postgres: migration805("BIGINT"),
  },
  {
    id: 806,
    name: "outside_agent_telemetry_bp79",
    sqlite: migration806("INTEGER", "REAL"),
    postgres: migration806("BIGINT", "DOUBLE PRECISION"),
  },
];

export const outsideHealthTelemetryTables = [
  "outside_connection_health",
  "outside_breaker_held_runs",
  "outside_agent_telemetry",
] as const;

// ---------------------------------------------------------------------------
// Row Types & Mappers
// ---------------------------------------------------------------------------

interface HealthRow {
  workspace_id: string;
  connection_id: string;
  breaker_state: string;
  failure_threshold: number | string;
  open_duration_ms: number | string;
  consecutive_failures: number | string;
  rolling_success_count: number | string;
  rolling_error_count: number | string;
  rolling_latency_sum_ms: number | string;
  rolling_latency_count: number | string;
  credential_issue_kind: string;
  credential_issue_at: number | string | null;
  overdue_callback_count: number | string;
  sync_lag_ms: number | string | null;
  steward_user_ids_json: string;
  steward_group_ids_json: string;
  outside_contact_name: string | null;
  outside_contact_email: string | null;
  outside_contact_note: string | null;
  active_incident_id: string | null;
  opened_at: number | string | null;
  next_probe_at: number | string | null;
  last_error: string | null;
  last_checked_at: number | string | null;
  updated_at: number | string;
}

interface HeldRunRow {
  id: string;
  workspace_id: string;
  connection_id: string;
  flow_run_id: string;
  task_id: string | null;
  reason: string;
  held_at: number | string;
  resumed_at: number | string | null;
}

interface TelemetryRow {
  id: string;
  workspace_id: string;
  agent_id: string;
  grant_id: string | null;
  actor_user_id: string | null;
  decision_id: string | null;
  correlation_id: string | null;
  channel: string;
  operation_name: string;
  status: string;
  graded_outcome: string | null;
  feedback_verdict: string | null;
  telemetry_present: number | string;
  telemetry_label: string;
  gen_ai_system: string | null;
  gen_ai_request_model: string | null;
  gen_ai_input_tokens: number | string | null;
  gen_ai_output_tokens: number | string | null;
  gen_ai_cost_usd: number | string | null;
  duration_ms: number | string | null;
  recorded_at: number | string;
  metadata_json: string | null;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function healthFromRow(row: HealthRow): OutsideConnectionHealth {
  const contact: OutsideContact | undefined = (row.outside_contact_name || row.outside_contact_email || row.outside_contact_note)
    ? {
        ...(row.outside_contact_name ? { name: row.outside_contact_name } : {}),
        ...(row.outside_contact_email ? { email: row.outside_contact_email } : {}),
        ...(row.outside_contact_note ? { note: row.outside_contact_note } : {}),
      }
    : undefined;
  return {
    workspaceId: row.workspace_id,
    connectionId: row.connection_id,
    breakerState: row.breaker_state as BreakerState,
    failureThreshold: Number(row.failure_threshold),
    openDurationMs: Number(row.open_duration_ms),
    consecutiveFailures: Number(row.consecutive_failures),
    rollingSuccessCount: Number(row.rolling_success_count),
    rollingErrorCount: Number(row.rolling_error_count),
    rollingLatencySumMs: Number(row.rolling_latency_sum_ms),
    rollingLatencyCount: Number(row.rolling_latency_count),
    credentialIssueKind: row.credential_issue_kind as CredentialIssueKind,
    ...(row.credential_issue_at !== null && row.credential_issue_at !== undefined
      ? { credentialIssueAt: Number(row.credential_issue_at) }
      : {}),
    overdueCallbackCount: Number(row.overdue_callback_count),
    ...(row.sync_lag_ms !== null && row.sync_lag_ms !== undefined ? { syncLagMs: Number(row.sync_lag_ms) } : {}),
    stewardUserIds: parseJsonArray(row.steward_user_ids_json),
    stewardGroupIds: parseJsonArray(row.steward_group_ids_json),
    ...(contact ? { outsideContact: contact } : {}),
    ...(row.active_incident_id ? { activeIncidentId: row.active_incident_id } : {}),
    ...(row.opened_at !== null && row.opened_at !== undefined ? { openedAt: Number(row.opened_at) } : {}),
    ...(row.next_probe_at !== null && row.next_probe_at !== undefined ? { nextProbeAt: Number(row.next_probe_at) } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_checked_at !== null && row.last_checked_at !== undefined ? { lastCheckedAt: Number(row.last_checked_at) } : {}),
    updatedAt: Number(row.updated_at),
  };
}

function healthValues(h: OutsideConnectionHealth): unknown[] {
  return [
    h.workspaceId,
    h.connectionId,
    h.breakerState,
    h.failureThreshold,
    h.openDurationMs,
    h.consecutiveFailures,
    h.rollingSuccessCount,
    h.rollingErrorCount,
    h.rollingLatencySumMs,
    h.rollingLatencyCount,
    h.credentialIssueKind,
    h.credentialIssueAt ?? null,
    h.overdueCallbackCount,
    h.syncLagMs ?? null,
    JSON.stringify(h.stewardUserIds),
    JSON.stringify(h.stewardGroupIds),
    h.outsideContact?.name ?? null,
    h.outsideContact?.email ?? null,
    h.outsideContact?.note ?? null,
    h.activeIncidentId ?? null,
    h.openedAt ?? null,
    h.nextProbeAt ?? null,
    h.lastError ?? null,
    h.lastCheckedAt ?? null,
    h.updatedAt,
  ];
}

function heldRunFromRow(row: HeldRunRow): OutsideBreakerHeldRun {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    connectionId: row.connection_id,
    flowRunId: row.flow_run_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    reason: row.reason,
    heldAt: Number(row.held_at),
    ...(row.resumed_at !== null && row.resumed_at !== undefined ? { resumedAt: Number(row.resumed_at) } : {}),
  };
}

function telemetryFromRow(row: TelemetryRow): OutsideAgentTelemetryRecord {
  const metadata = parseJsonObj(row.metadata_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    ...(row.grant_id ? { grantId: row.grant_id } : {}),
    ...(row.actor_user_id ? { actorUserId: row.actor_user_id } : {}),
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    channel: row.channel as OutsideAgentChannel,
    operationName: row.operation_name,
    status: row.status as OutsideAgentStatus,
    ...(row.graded_outcome ? { gradedOutcome: row.graded_outcome as GradedOutcomeState } : {}),
    ...(row.feedback_verdict ? { feedbackVerdict: row.feedback_verdict as OutsideAgentFeedbackVerdict } : {}),
    telemetryPresent: Number(row.telemetry_present) === 1,
    telemetryLabel: row.telemetry_label as OutsideAgentTelemetryLabel,
    ...(row.gen_ai_system ? { genAiSystem: row.gen_ai_system } : {}),
    ...(row.gen_ai_request_model ? { genAiRequestModel: row.gen_ai_request_model } : {}),
    ...(row.gen_ai_input_tokens !== null && row.gen_ai_input_tokens !== undefined
      ? { genAiInputTokens: Number(row.gen_ai_input_tokens) }
      : {}),
    ...(row.gen_ai_output_tokens !== null && row.gen_ai_output_tokens !== undefined
      ? { genAiOutputTokens: Number(row.gen_ai_output_tokens) }
      : {}),
    ...(row.gen_ai_cost_usd !== null && row.gen_ai_cost_usd !== undefined
      ? { genAiCostUsd: Number(row.gen_ai_cost_usd) }
      : {}),
    ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
    recordedAt: Number(row.recorded_at),
    ...(metadata ? { metadata } : {}),
  };
}

function telemetryValues(r: OutsideAgentTelemetryRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.agentId,
    r.grantId ?? null,
    r.actorUserId ?? null,
    r.decisionId ?? null,
    r.correlationId ?? null,
    r.channel,
    r.operationName,
    r.status,
    r.gradedOutcome ?? null,
    r.feedbackVerdict ?? null,
    r.telemetryPresent ? 1 : 0,
    r.telemetryLabel,
    r.genAiSystem ?? null,
    r.genAiRequestModel ?? null,
    r.genAiInputTokens ?? null,
    r.genAiOutputTokens ?? null,
    r.genAiCostUsd ?? null,
    r.durationMs ?? null,
    r.recordedAt,
    r.metadata ? JSON.stringify(r.metadata) : null,
  ];
}

function computeNextHealthFromObservation(
  existing: OutsideConnectionHealth,
  input: RecordObservationAtomicInput,
): RecordObservationAtomicResult {
  const prev = existing.breakerState;
  const previousIncidentId = existing.activeIncidentId;
  const next: OutsideConnectionHealth = {
    ...existing,
    stewardUserIds: [...existing.stewardUserIds],
    stewardGroupIds: [...existing.stewardGroupIds],
    ...(existing.outsideContact ? { outsideContact: { ...existing.outsideContact } } : {}),
  };

  if (input.latencyMs !== undefined && Number.isFinite(input.latencyMs) && input.latencyMs >= 0) {
    next.rollingLatencySumMs += Math.round(input.latencyMs);
    next.rollingLatencyCount += 1;
  }
  if (input.overdueCallbackCount !== undefined) {
    next.overdueCallbackCount = Math.max(0, Math.round(input.overdueCallbackCount));
  } else if (input.overdueCallbackDelta !== undefined) {
    next.overdueCallbackCount = Math.max(0, next.overdueCallbackCount + Math.round(input.overdueCallbackDelta));
  }
  if (input.syncLagMs !== undefined) {
    next.syncLagMs = Math.max(0, Math.round(input.syncLagMs));
  }
  if (input.credentialIssueKind !== undefined) {
    next.credentialIssueKind = input.credentialIssueKind;
    if (input.credentialIssueKind === "none") delete next.credentialIssueAt;
    else next.credentialIssueAt = input.at;
  }
  next.lastCheckedAt = input.at;
  next.updatedAt = input.at;

  let openedNow = false;
  let closedNow = false;

  if (input.ok) {
    next.rollingSuccessCount += 1;
    next.consecutiveFailures = 0;
    delete next.lastError;
    if (input.credentialIssueKind === undefined && next.credentialIssueKind === "refused_signin") {
      next.credentialIssueKind = "none";
      delete next.credentialIssueAt;
    }
    if (prev === "half_open" || (prev === "open" && input.isProbe)) {
      next.breakerState = "closed";
      delete next.openedAt;
      delete next.nextProbeAt;
      delete next.activeIncidentId;
      closedNow = true;
    }
  } else {
    next.rollingErrorCount += 1;
    next.consecutiveFailures += 1;
    if (input.error?.trim()) next.lastError = input.error.trim().slice(0, 1000);
    if ((prev === "closed" && next.consecutiveFailures >= next.failureThreshold) || prev === "half_open") {
      next.breakerState = "open";
      next.openedAt = input.at;
      next.nextProbeAt = input.at + next.openDurationMs;
      openedNow = true;
    }
  }

  return {
    health: next,
    previousState: prev,
    openedNow,
    closedNow,
    ...(previousIncidentId ? { previousIncidentId } : {}),
  };
}

function applyStewardConfig(
  existing: OutsideConnectionHealth,
  input: ConfigureStewardInput,
): OutsideConnectionHealth {
  const next: OutsideConnectionHealth = {
    ...existing,
    stewardUserIds: input.stewardUserIds !== undefined ? [...new Set(input.stewardUserIds)] : [...existing.stewardUserIds],
    stewardGroupIds: input.stewardGroupIds !== undefined ? [...new Set(input.stewardGroupIds)] : [...existing.stewardGroupIds],
    failureThreshold: input.failureThreshold ?? existing.failureThreshold,
    openDurationMs: input.openDurationMs ?? existing.openDurationMs,
    updatedAt: input.at,
  };
  if (input.outsideContact === null) {
    delete next.outsideContact;
  } else if (input.outsideContact !== undefined) {
    const cleaned: OutsideContact = {
      ...(input.outsideContact.name?.trim() ? { name: input.outsideContact.name.trim() } : {}),
      ...(input.outsideContact.email?.trim() ? { email: input.outsideContact.email.trim() } : {}),
      ...(input.outsideContact.note?.trim() ? { note: input.outsideContact.note.trim() } : {}),
    };
    if (cleaned.name || cleaned.email || cleaned.note) next.outsideContact = cleaned;
    else delete next.outsideContact;
  }
  return next;
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

const HEALTH_COLUMNS = `workspace_id, connection_id, breaker_state, failure_threshold, open_duration_ms,
  consecutive_failures, rolling_success_count, rolling_error_count, rolling_latency_sum_ms, rolling_latency_count,
  credential_issue_kind, credential_issue_at, overdue_callback_count, sync_lag_ms,
  steward_user_ids_json, steward_group_ids_json, outside_contact_name, outside_contact_email, outside_contact_note,
  active_incident_id, opened_at, next_probe_at, last_error, last_checked_at, updated_at`;

const HEALTH_UPDATE_SET = (p: "excluded" | "EXCLUDED") => `
  breaker_state = ${p}.breaker_state,
  failure_threshold = ${p}.failure_threshold,
  open_duration_ms = ${p}.open_duration_ms,
  consecutive_failures = ${p}.consecutive_failures,
  rolling_success_count = ${p}.rolling_success_count,
  rolling_error_count = ${p}.rolling_error_count,
  rolling_latency_sum_ms = ${p}.rolling_latency_sum_ms,
  rolling_latency_count = ${p}.rolling_latency_count,
  credential_issue_kind = ${p}.credential_issue_kind,
  credential_issue_at = ${p}.credential_issue_at,
  overdue_callback_count = ${p}.overdue_callback_count,
  sync_lag_ms = ${p}.sync_lag_ms,
  steward_user_ids_json = ${p}.steward_user_ids_json,
  steward_group_ids_json = ${p}.steward_group_ids_json,
  outside_contact_name = ${p}.outside_contact_name,
  outside_contact_email = ${p}.outside_contact_email,
  outside_contact_note = ${p}.outside_contact_note,
  active_incident_id = ${p}.active_incident_id,
  opened_at = ${p}.opened_at,
  next_probe_at = ${p}.next_probe_at,
  last_error = ${p}.last_error,
  last_checked_at = ${p}.last_checked_at,
  updated_at = ${p}.updated_at`;

const TELEMETRY_COLUMNS = `id, workspace_id, agent_id, grant_id, actor_user_id, decision_id, correlation_id,
  channel, operation_name, status, graded_outcome, feedback_verdict, telemetry_present, telemetry_label,
  gen_ai_system, gen_ai_request_model, gen_ai_input_tokens, gen_ai_output_tokens, gen_ai_cost_usd,
  duration_ms, recorded_at, metadata_json`;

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

export function sqliteOutsideHealthTelemetry(database: SqliteDatabase): OutsideHealthTelemetryRepository {
  const sql = (text: string) => database.prepare(text);

  const getHealthSql = sql("SELECT * FROM outside_connection_health WHERE workspace_id = ? AND connection_id = ?");
  const upsertHealthSql = sql(`INSERT INTO outside_connection_health (${HEALTH_COLUMNS})
    VALUES (${marks(25)})
    ON CONFLICT (workspace_id, connection_id) DO UPDATE SET ${HEALTH_UPDATE_SET("excluded")}`);
  const transitionHalfOpenSql = sql(`UPDATE outside_connection_health
    SET breaker_state = 'half_open', last_checked_at = ?, updated_at = ?
    WHERE workspace_id = ? AND connection_id = ? AND breaker_state = 'open'
      AND (? = 1 OR next_probe_at IS NULL OR next_probe_at <= ?)`);
  const setIncidentSql = sql(`UPDATE outside_connection_health
    SET active_incident_id = ?, updated_at = ?
    WHERE workspace_id = ? AND connection_id = ?`);

  const findActiveHeldSql = sql(`SELECT * FROM outside_breaker_held_runs
    WHERE workspace_id = ? AND connection_id = ? AND flow_run_id = ? AND resumed_at IS NULL
    ORDER BY held_at ASC LIMIT 1`);
  const insertHeldSql = sql(`INSERT INTO outside_breaker_held_runs (
      id, workspace_id, connection_id, flow_run_id, task_id, reason, held_at, resumed_at
    ) VALUES (${marks(8)})`);
  const listActiveHeldForConnSql = sql(`SELECT * FROM outside_breaker_held_runs
    WHERE workspace_id = ? AND connection_id = ? AND resumed_at IS NULL
    ORDER BY held_at ASC, id ASC`);
  const markHeldResumedSql = sql(`UPDATE outside_breaker_held_runs
    SET resumed_at = ?
    WHERE workspace_id = ? AND connection_id = ? AND resumed_at IS NULL`);

  const insertTelemetrySql = sql(`INSERT INTO outside_agent_telemetry (${TELEMETRY_COLUMNS}) VALUES (${marks(22)})`);

  return sqliteRepoOf<OutsideHealthTelemetryRepository>(database, {
    getHealth(workspaceId, connectionId) {
      const row = getHealthSql.get(workspaceId, connectionId) as HealthRow | undefined;
      return row ? healthFromRow(row) : undefined;
    },
    listHealth(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.breakerState) { where.push("breaker_state = ?"); params.push(filter.breakerState); }
      if (filter.credentialIssueKind) { where.push("credential_issue_kind = ?"); params.push(filter.credentialIssueKind); }
      params.push(Math.max(1, Math.min(500, filter.limit ?? 200)));
      const rows = database.prepare(
        `SELECT * FROM outside_connection_health WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, connection_id ASC LIMIT ?`,
      ).all(...params) as HealthRow[];
      return rows.map(healthFromRow);
    },
    upsertHealth(record) {
      upsertHealthSql.run(...healthValues(record));
      return healthFromRow(getHealthSql.get(record.workspaceId, record.connectionId) as HealthRow);
    },
    configureSteward(input) {
      const row = getHealthSql.get(input.workspaceId, input.connectionId) as HealthRow | undefined;
      const existing = row ? healthFromRow(row) : defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
      const next = applyStewardConfig(existing, input);
      upsertHealthSql.run(...healthValues(next));
      return healthFromRow(getHealthSql.get(input.workspaceId, input.connectionId) as HealthRow);
    },
    recordObservationAtomic(input) {
      const tx = database.transaction(() => {
        const row = getHealthSql.get(input.workspaceId, input.connectionId) as HealthRow | undefined;
        const existing = row ? healthFromRow(row) : defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
        const computed = computeNextHealthFromObservation(existing, input);
        upsertHealthSql.run(...healthValues(computed.health));
        const saved = healthFromRow(getHealthSql.get(input.workspaceId, input.connectionId) as HealthRow);
        return { ...computed, health: saved };
      });
      return tx();
    },
    evaluateFlowGateAtomic(input) {
      const tx = database.transaction(() => {
        const row = getHealthSql.get(input.workspaceId, input.connectionId) as HealthRow | undefined;
        if (!row) return { allow: true as const, isProbe: false };
        const existing = healthFromRow(row);
        if (existing.breakerState === "closed") {
          return { allow: true as const, isProbe: false };
        }
        if (existing.breakerState === "open" && (existing.nextProbeAt === undefined || input.at >= existing.nextProbeAt)) {
          const res = transitionHalfOpenSql.run(input.at, input.at, input.workspaceId, input.connectionId, 0, input.at);
          if (Number(res.changes ?? 0) > 0) {
            return { allow: true as const, isProbe: true };
          }
        }
        const active = findActiveHeldSql.get(input.workspaceId, input.connectionId, input.flowRunId) as HeldRunRow | undefined;
        if (active) {
          return {
            allow: false as const,
            heldRun: heldRunFromRow(active),
            ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
          };
        }
        insertHeldSql.run(
          input.heldRunId,
          input.workspaceId,
          input.connectionId,
          input.flowRunId,
          input.taskId ?? null,
          input.reason,
          input.at,
          null,
        );
        return {
          allow: false as const,
          heldRun: {
            id: input.heldRunId,
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            flowRunId: input.flowRunId,
            ...(input.taskId ? { taskId: input.taskId } : {}),
            reason: input.reason,
            heldAt: input.at,
          },
          ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
        };
      });
      return tx();
    },
    transitionToHalfOpenAtomic(workspaceId, connectionId, at, force = false) {
      const res = transitionHalfOpenSql.run(at, at, workspaceId, connectionId, force ? 1 : 0, at);
      const row = getHealthSql.get(workspaceId, connectionId) as HealthRow | undefined;
      return {
        transitioned: Number(res.changes ?? 0) > 0,
        ...(row ? { health: healthFromRow(row) } : {}),
      };
    },
    closeBreakerAtomic(workspaceId, connectionId, at, clearIncident = true) {
      const tx = database.transaction(() => {
        const row = getHealthSql.get(workspaceId, connectionId) as HealthRow | undefined;
        if (!row) return { transitioned: false };
        const existing = healthFromRow(row);
        const wasNotClosed = existing.breakerState !== "closed";
        const previousIncidentId = existing.activeIncidentId;
        const next: OutsideConnectionHealth = {
          ...existing,
          breakerState: "closed",
          consecutiveFailures: 0,
          lastCheckedAt: at,
          updatedAt: at,
        };
        delete next.openedAt;
        delete next.nextProbeAt;
        delete next.lastError;
        if (clearIncident) delete next.activeIncidentId;
        upsertHealthSql.run(...healthValues(next));
        const saved = healthFromRow(getHealthSql.get(workspaceId, connectionId) as HealthRow);
        return {
          transitioned: wasNotClosed,
          health: saved,
          ...(previousIncidentId ? { previousIncidentId } : {}),
        };
      });
      return tx();
    },
    setActiveIncident(workspaceId, connectionId, incidentId, at) {
      setIncidentSql.run(incidentId, at, workspaceId, connectionId);
    },
    addHeldRun(record) {
      const tx = database.transaction(() => {
        const existing = findActiveHeldSql.get(record.workspaceId, record.connectionId, record.flowRunId) as HeldRunRow | undefined;
        if (existing) return heldRunFromRow(existing);
        insertHeldSql.run(
          record.id,
          record.workspaceId,
          record.connectionId,
          record.flowRunId,
          record.taskId ?? null,
          record.reason,
          record.heldAt,
          record.resumedAt ?? null,
        );
        return { ...record };
      });
      return tx();
    },
    listHeldRuns(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.flowRunId) { where.push("flow_run_id = ?"); params.push(filter.flowRunId); }
      if (filter.onlyActive) { where.push("resumed_at IS NULL"); }
      params.push(Math.max(1, Math.min(1000, filter.limit ?? 500)));
      const rows = database.prepare(
        `SELECT * FROM outside_breaker_held_runs WHERE ${where.join(" AND ")} ORDER BY held_at ASC, id ASC LIMIT ?`,
      ).all(...params) as HeldRunRow[];
      return rows.map(heldRunFromRow);
    },
    countActiveHeldRuns(workspaceId, connectionId) {
      const where = ["workspace_id = ?", "resumed_at IS NULL"];
      const params: unknown[] = [workspaceId];
      if (connectionId) { where.push("connection_id = ?"); params.push(connectionId); }
      const rows = database.prepare(
        `SELECT connection_id, COUNT(*) AS cnt FROM outside_breaker_held_runs WHERE ${where.join(" AND ")} GROUP BY connection_id`,
      ).all(...params) as { connection_id: string; cnt: number | string }[];
      const map = new Map<string, number>();
      for (const r of rows) map.set(r.connection_id, Number(r.cnt));
      return map;
    },
    claimResumableHeldRuns(workspaceId, connectionId, resumedAt) {
      const tx = database.transaction(() => {
        const active = listActiveHeldForConnSql.all(workspaceId, connectionId) as HeldRunRow[];
        if (!active.length) return [];
        markHeldResumedSql.run(resumedAt, workspaceId, connectionId);
        return active.map((r) => ({ ...heldRunFromRow(r), resumedAt }));
      });
      return tx();
    },
    putAgentTelemetry(record) {
      try {
        insertTelemetrySql.run(...telemetryValues(record));
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new WorkspaceError("conflict", `Outside agent telemetry record "${record.id}" already exists.`);
        }
        throw err;
      }
      return { ...record };
    },
    listAgentTelemetry(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.agentId) { where.push("agent_id = ?"); params.push(filter.agentId); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.correlationId) { where.push("correlation_id = ?"); params.push(filter.correlationId); }
      if (filter.channel) { where.push("channel = ?"); params.push(filter.channel); }
      if (filter.telemetryPresent !== undefined) { where.push("telemetry_present = ?"); params.push(filter.telemetryPresent ? 1 : 0); }
      if (filter.sinceMs !== undefined) { where.push("recorded_at >= ?"); params.push(filter.sinceMs); }
      if (filter.untilMs !== undefined) { where.push("recorded_at <= ?"); params.push(filter.untilMs); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      const rows = database.prepare(
        `SELECT * FROM outside_agent_telemetry WHERE ${where.join(" AND ")} ORDER BY recorded_at DESC, id ASC LIMIT ?`,
      ).all(...params) as TelemetryRow[];
      return rows.map(telemetryFromRow);
    },
  });
}

// ---------------------------------------------------------------------------
// PostgreSQL Repository
// ---------------------------------------------------------------------------

export function postgresOutsideHealthTelemetry(database: PostgresDatabase): OutsideHealthTelemetryRepository {
  const upsertPgSql = `INSERT INTO outside_connection_health (${HEALTH_COLUMNS})
    VALUES (${ph(25)})
    ON CONFLICT (workspace_id, connection_id) DO UPDATE SET ${HEALTH_UPDATE_SET("EXCLUDED")}
    RETURNING *`;

  const base = pgRepoOf<OutsideHealthTelemetryRepository>(database, {
    getHealth: async (on, workspaceId, connectionId) => {
      const row = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2",
        [workspaceId, connectionId],
      )).rows[0];
      return row ? healthFromRow(row) : undefined;
    },
    listHealth: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.breakerState) { params.push(filter.breakerState); where.push(`breaker_state = $${params.length}`); }
      if (filter.credentialIssueKind) { params.push(filter.credentialIssueKind); where.push(`credential_issue_kind = $${params.length}`); }
      params.push(Math.max(1, Math.min(500, filter.limit ?? 200)));
      return (await on.query<HealthRow>(
        `SELECT * FROM outside_connection_health WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, connection_id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(healthFromRow);
    },
    upsertHealth: async (on, record) => {
      const saved = (await on.query<HealthRow>(upsertPgSql, healthValues(record))).rows[0];
      return healthFromRow(saved);
    },
    configureSteward: async (on, input) => {
      await on.query(
        `INSERT INTO outside_connection_health (
           workspace_id, connection_id, breaker_state, failure_threshold, open_duration_ms, updated_at
         ) VALUES ($1, $2, 'closed', $3, $4, $5)
         ON CONFLICT (workspace_id, connection_id) DO NOTHING`,
        [input.workspaceId, input.connectionId, DEFAULT_FAILURE_THRESHOLD, DEFAULT_OPEN_DURATION_MS, input.at],
      );
      const row = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
        [input.workspaceId, input.connectionId],
      )).rows[0];
      const existing = row ? healthFromRow(row) : defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
      const next = applyStewardConfig(existing, input);
      const saved = (await on.query<HealthRow>(upsertPgSql, healthValues(next))).rows[0];
      return healthFromRow(saved);
    },
    recordObservationAtomic: async (on, input) => {
      await on.query(
        `INSERT INTO outside_connection_health (
           workspace_id, connection_id, breaker_state, failure_threshold, open_duration_ms, updated_at
         ) VALUES ($1, $2, 'closed', $3, $4, $5)
         ON CONFLICT (workspace_id, connection_id) DO NOTHING`,
        [input.workspaceId, input.connectionId, DEFAULT_FAILURE_THRESHOLD, DEFAULT_OPEN_DURATION_MS, input.at],
      );
      const row = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
        [input.workspaceId, input.connectionId],
      )).rows[0];
      const existing = row ? healthFromRow(row) : defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
      const computed = computeNextHealthFromObservation(existing, input);
      const saved = (await on.query<HealthRow>(upsertPgSql, healthValues(computed.health))).rows[0];
      return { ...computed, health: healthFromRow(saved) };
    },
    evaluateFlowGateAtomic: async (on, input) => {
      const row = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
        [input.workspaceId, input.connectionId],
      )).rows[0];
      if (!row) return { allow: true as const, isProbe: false };
      const existing = healthFromRow(row);
      if (existing.breakerState === "closed") {
        return { allow: true as const, isProbe: false };
      }
      if (existing.breakerState === "open" && (existing.nextProbeAt === undefined || input.at >= existing.nextProbeAt)) {
        await on.query(
          `UPDATE outside_connection_health
           SET breaker_state = 'half_open', last_checked_at = $1, updated_at = $1
           WHERE workspace_id = $2 AND connection_id = $3 AND breaker_state = 'open'`,
          [input.at, input.workspaceId, input.connectionId],
        );
        return { allow: true as const, isProbe: true };
      }
      const active = (await on.query<HeldRunRow>(
        `SELECT * FROM outside_breaker_held_runs
         WHERE workspace_id = $1 AND connection_id = $2 AND flow_run_id = $3 AND resumed_at IS NULL
         ORDER BY held_at ASC LIMIT 1`,
        [input.workspaceId, input.connectionId, input.flowRunId],
      )).rows[0];
      if (active) {
        return {
          allow: false as const,
          heldRun: heldRunFromRow(active),
          ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
        };
      }
      const inserted = (await on.query<HeldRunRow>(
        `INSERT INTO outside_breaker_held_runs (
           id, workspace_id, connection_id, flow_run_id, task_id, reason, held_at, resumed_at
         ) VALUES (${ph(8)}) RETURNING *`,
        [
          input.heldRunId,
          input.workspaceId,
          input.connectionId,
          input.flowRunId,
          input.taskId ?? null,
          input.reason,
          input.at,
          null,
        ],
      )).rows[0];
      return {
        allow: false as const,
        heldRun: heldRunFromRow(inserted),
        ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
      };
    },
    transitionToHalfOpenAtomic: async (on, workspaceId, connectionId, at, force = false) => {
      const res = await on.query<HealthRow>(
        `UPDATE outside_connection_health
         SET breaker_state = 'half_open', last_checked_at = $1, updated_at = $1
         WHERE workspace_id = $2 AND connection_id = $3 AND breaker_state = 'open'
           AND ($4::boolean OR next_probe_at IS NULL OR next_probe_at <= $1)
         RETURNING *`,
        [at, workspaceId, connectionId, force],
      );
      if (res.rows[0]) {
        return { transitioned: true, health: healthFromRow(res.rows[0]) };
      }
      const existing = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2",
        [workspaceId, connectionId],
      )).rows[0];
      return {
        transitioned: false,
        ...(existing ? { health: healthFromRow(existing) } : {}),
      };
    },
    closeBreakerAtomic: async (on, workspaceId, connectionId, at, clearIncident = true) => {
      const row = (await on.query<HealthRow>(
        "SELECT * FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
        [workspaceId, connectionId],
      )).rows[0];
      if (!row) return { transitioned: false };
      const existing = healthFromRow(row);
      const wasNotClosed = existing.breakerState !== "closed";
      const previousIncidentId = existing.activeIncidentId;
      const next: OutsideConnectionHealth = {
        ...existing,
        breakerState: "closed",
        consecutiveFailures: 0,
        lastCheckedAt: at,
        updatedAt: at,
      };
      delete next.openedAt;
      delete next.nextProbeAt;
      delete next.lastError;
      if (clearIncident) delete next.activeIncidentId;
      const saved = (await on.query<HealthRow>(upsertPgSql, healthValues(next))).rows[0];
      return {
        transitioned: wasNotClosed,
        health: healthFromRow(saved),
        ...(previousIncidentId ? { previousIncidentId } : {}),
      };
    },
    setActiveIncident: async (on, workspaceId, connectionId, incidentId, at) => {
      await on.query(
        `UPDATE outside_connection_health
         SET active_incident_id = $1, updated_at = $2
         WHERE workspace_id = $3 AND connection_id = $4`,
        [incidentId, at, workspaceId, connectionId],
      );
    },
    addHeldRun: async (on, record) => {
      await on.query(
        "SELECT 1 FROM outside_connection_health WHERE workspace_id = $1 AND connection_id = $2 FOR UPDATE",
        [record.workspaceId, record.connectionId],
      );
      const existing = (await on.query<HeldRunRow>(
        `SELECT * FROM outside_breaker_held_runs
         WHERE workspace_id = $1 AND connection_id = $2 AND flow_run_id = $3 AND resumed_at IS NULL
         ORDER BY held_at ASC LIMIT 1`,
        [record.workspaceId, record.connectionId, record.flowRunId],
      )).rows[0];
      if (existing) return heldRunFromRow(existing);
      const inserted = (await on.query<HeldRunRow>(
        `INSERT INTO outside_breaker_held_runs (
           id, workspace_id, connection_id, flow_run_id, task_id, reason, held_at, resumed_at
         ) VALUES (${ph(8)}) RETURNING *`,
        [
          record.id,
          record.workspaceId,
          record.connectionId,
          record.flowRunId,
          record.taskId ?? null,
          record.reason,
          record.heldAt,
          record.resumedAt ?? null,
        ],
      )).rows[0];
      return heldRunFromRow(inserted);
    },
    listHeldRuns: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.flowRunId) { params.push(filter.flowRunId); where.push(`flow_run_id = $${params.length}`); }
      if (filter.onlyActive) { where.push("resumed_at IS NULL"); }
      params.push(Math.max(1, Math.min(1000, filter.limit ?? 500)));
      return (await on.query<HeldRunRow>(
        `SELECT * FROM outside_breaker_held_runs WHERE ${where.join(" AND ")} ORDER BY held_at ASC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(heldRunFromRow);
    },
    countActiveHeldRuns: async (on, workspaceId, connectionId) => {
      const where = ["workspace_id = $1", "resumed_at IS NULL"];
      const params: unknown[] = [workspaceId];
      if (connectionId) { params.push(connectionId); where.push(`connection_id = $${params.length}`); }
      const rows = (await on.query<{ connection_id: string; cnt: string | number }>(
        `SELECT connection_id, COUNT(*) AS cnt FROM outside_breaker_held_runs WHERE ${where.join(" AND ")} GROUP BY connection_id`,
        params,
      )).rows;
      const map = new Map<string, number>();
      for (const r of rows) map.set(r.connection_id, Number(r.cnt));
      return map;
    },
    claimResumableHeldRuns: async (on, workspaceId, connectionId, resumedAt) => {
      const res = await on.query<HeldRunRow>(
        `UPDATE outside_breaker_held_runs
         SET resumed_at = $1
         WHERE workspace_id = $2 AND connection_id = $3 AND resumed_at IS NULL
         RETURNING *`,
        [resumedAt, workspaceId, connectionId],
      );
      return res.rows
        .map(heldRunFromRow)
        .sort((a, b) => a.heldAt - b.heldAt || a.id.localeCompare(b.id));
    },
    putAgentTelemetry: async (on, record) => {
      try {
        const inserted = (await on.query<TelemetryRow>(
          `INSERT INTO outside_agent_telemetry (${TELEMETRY_COLUMNS}) VALUES (${ph(22)}) RETURNING *`,
          telemetryValues(record),
        )).rows[0];
        return telemetryFromRow(inserted);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new WorkspaceError("conflict", `Outside agent telemetry record "${record.id}" already exists.`);
        }
        throw err;
      }
    },
    listAgentTelemetry: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.agentId) { params.push(filter.agentId); where.push(`agent_id = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.correlationId) { params.push(filter.correlationId); where.push(`correlation_id = $${params.length}`); }
      if (filter.channel) { params.push(filter.channel); where.push(`channel = $${params.length}`); }
      if (filter.telemetryPresent !== undefined) {
        params.push(filter.telemetryPresent ? 1 : 0);
        where.push(`telemetry_present = $${params.length}`);
      }
      if (filter.sinceMs !== undefined) { params.push(filter.sinceMs); where.push(`recorded_at >= $${params.length}`); }
      if (filter.untilMs !== undefined) { params.push(filter.untilMs); where.push(`recorded_at <= $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      return (await on.query<TelemetryRow>(
        `SELECT * FROM outside_agent_telemetry WHERE ${where.join(" AND ")} ORDER BY recorded_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(telemetryFromRow);
    },
  }, { joins: true });

  return {
    ...base,
    configureSteward: (input) => base.atomically((tx) => tx.configureSteward(input)),
    recordObservationAtomic: (input) => base.atomically((tx) => tx.recordObservationAtomic(input)),
    evaluateFlowGateAtomic: (input) => base.atomically((tx) => tx.evaluateFlowGateAtomic(input)),
    closeBreakerAtomic: (workspaceId, connectionId, at, clearIncident) =>
      base.atomically((tx) => tx.closeBreakerAtomic(workspaceId, connectionId, at, clearIncident)),
    addHeldRun: (record) => base.atomically((tx) => tx.addHeldRun(record)),
  };
}
