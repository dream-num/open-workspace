import { checkedAudioSeconds, linePoolMeters } from "@open-workspace/models-server/repository";
import type { Actor } from "@open-workspace/core/context";
import type { ModelAllowance, ModelKind, ReasoningEffort } from "@open-workspace/server-core/models";
import type {
  ConnectionHealth, FeatureArrival, FeatureSetting, KindDefault, ModelBudgetReservation, ModelBudgetTotals, ModelCapability, ModelConnection, ModelEntry, ModelMeter, ModelRef, ModelRoleBinding, UsageOutcome, UsagePlace, UsageRecord, UseSetting, UseUsageSummary,
} from "@open-workspace/models-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The models module's tables (modules/models, A1): connections, the models they offer and the defaults by kind are
 * the deployment's; each organization's uses and usage carry its workspace. A connection keeps the reference of its
 * sealed key, never the key. Lists and small records are JSON text in both databases.
 */

const tables = (big: string) => `
  CREATE TABLE models_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    preset TEXT NOT NULL,
    address TEXT,
    key_ref TEXT,
    region TEXT,
    private INTEGER NOT NULL,
    limits TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    health TEXT,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL
  );
  CREATE TABLE models_models (
    connection_id TEXT NOT NULL REFERENCES models_connections (id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    name TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    corrected INTEGER NOT NULL,
    context_length INTEGER,
    price TEXT,
    enabled INTEGER NOT NULL,
    PRIMARY KEY (connection_id, model)
  );
  CREATE TABLE models_defaults (
    kind TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    model TEXT NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL,
    FOREIGN KEY (connection_id, model) REFERENCES models_models (connection_id, model) ON DELETE CASCADE
  );
  CREATE TABLE models_uses (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    use_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    model TEXT,
    fallbacks TEXT NOT NULL,
    version INTEGER NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, use_id)
  );
  CREATE TABLE models_usage (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    at ${big} NOT NULL,
    actor TEXT NOT NULL,
    module TEXT NOT NULL,
    use_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    model TEXT NOT NULL,
    operation TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cost_micros ${big},
    duration_ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT,
    request_id TEXT NOT NULL,
    attempt INTEGER NOT NULL
  );
  CREATE INDEX models_usage_workspace ON models_usage (workspace_id, at);
`;

/*
 * AI features an administrator turns on (A6, decision 0054). An organization's switch of each feature; the features
 * the deployment has had, to tell a later one apart; and the organizations that existed when this step was installed,
 * whose features the models module turns on once from what they used then (point 6): a use that was on and resolved
 * to a model keeps it. Only an organization that could have used a model is written down: one with a use of its own
 * chosen, or any while the deployment had a default. A new database has neither, nor has an organization made later,
 * and those start with every feature off.
 */
const features = (big: string) => `
  CREATE TABLE models_features (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    feature_id TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    noticed INTEGER NOT NULL,
    version INTEGER NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, feature_id)
  );
  CREATE TABLE models_feature_arrivals (
    feature_id TEXT PRIMARY KEY,
    arrived_at ${big} NOT NULL,
    announced INTEGER NOT NULL
  );
  CREATE TABLE models_feature_moves (
    workspace_id TEXT PRIMARY KEY
  );
  INSERT INTO models_feature_moves (workspace_id) SELECT id FROM workspaces
    WHERE EXISTS (SELECT 1 FROM models_defaults) OR EXISTS (SELECT 1 FROM models_uses WHERE models_uses.workspace_id = workspaces.id);
`;

const meters = `
  ALTER TABLE models_usage ADD COLUMN meter TEXT NOT NULL DEFAULT 'service';
  ALTER TABLE models_usage ADD COLUMN app TEXT;
  UPDATE models_usage SET meter = 'conversation' WHERE use_id IN ('copilot.chat', 'copilot.voice', 'copilot.speech');
  UPDATE models_usage SET meter = 'onItsOwn' WHERE use_id IN ('copilot.autonomous', 'copilot.triage');
  CREATE INDEX models_usage_meter ON models_usage (workspace_id, meter, at);
`;

const budgetTables = (big: string) => `
  CREATE TABLE models_budget_reservations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    month_at ${big} NOT NULL,
    actor_id TEXT NOT NULL,
    meter TEXT NOT NULL,
    reserved_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    estimate_micros ${big} NOT NULL CHECK (estimate_micros >= 0)
  );
  CREATE INDEX models_budget_period ON models_budget_reservations(workspace_id, month_at, expires_at);
  ALTER TABLE models_usage ADD COLUMN budget_reservation_id TEXT;
  CREATE UNIQUE INDEX models_usage_reservation ON models_usage(budget_reservation_id) WHERE budget_reservation_id IS NOT NULL;
`;

const allowanceColumns = `
  ALTER TABLE models_usage ADD COLUMN allowance TEXT;
  ALTER TABLE models_budget_reservations ADD COLUMN allowance TEXT;
  CREATE INDEX models_usage_allowance ON models_usage (workspace_id, allowance, at) WHERE allowance IS NOT NULL;
`;

const placeColumns = `
  ALTER TABLE models_usage ADD COLUMN place_type TEXT;
  ALTER TABLE models_usage ADD COLUMN place_id TEXT;
  CREATE INDEX models_usage_place ON models_usage (workspace_id, place_type, place_id, at);
  ALTER TABLE models_budget_reservations ADD COLUMN place_type TEXT;
  ALTER TABLE models_budget_reservations ADD COLUMN place_id TEXT;
`;

/*
 * Part R (BP61): Models by Role (migrations 650-652, strictly additive).
 * - 650: Per-organization role bindings (`models_role_bindings`) with primary model and fallback model,
 *        carrying transitive ON DELETE CASCADE from `workspaces(id)`.
 * - 651: Additive role-following and override audit metadata columns on `models_uses`.
 * - 652: Data-preserving role seeding from existing `models_defaults` and one-time upgrade reconciliation
 *        queue (`models_role_moves`) so existing uses matching their kind default transition to `follows_role = 1`
 *        while custom-bound uses stay explicit overrides (`follows_role = 0`) with zero model change on upgrade.
 */
const roleBindingsTable = (big: string) => `
  CREATE TABLE models_role_bindings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    role_kind TEXT NOT NULL CHECK (role_kind IN ('chat', 'fast', 'vision', 'embedding', 'speech', 'transcription', 'translation', 'image')),
    connection_id TEXT,
    model_id TEXT,
    fallback_connection_id TEXT,
    fallback_model_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, role_kind)
  );
  CREATE INDEX models_role_bindings_model ON models_role_bindings (connection_id, model_id);
`;

const useRoleColumns = (big: string) => `
  ALTER TABLE models_uses ADD COLUMN follows_role INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE models_uses ADD COLUMN override_reason TEXT;
  ALTER TABLE models_uses ADD COLUMN override_by TEXT;
  ALTER TABLE models_uses ADD COLUMN override_at ${big};
`;

const roleMovesSeed = `
  CREATE TABLE models_role_moves (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE
  );
  INSERT INTO models_role_bindings (workspace_id, role_kind, connection_id, model_id, fallback_connection_id, fallback_model_id, version, updated_by, updated_at)
  SELECT w.id, d.kind, d.connection_id, d.model, NULL, NULL, 1, 'upgrade', d.changed_at
  FROM workspaces w
  CROSS JOIN models_defaults d
  WHERE d.kind IN ('chat', 'fast', 'vision', 'embedding', 'speech', 'transcription', 'translation', 'image')
  ON CONFLICT (workspace_id, role_kind) DO NOTHING;
  INSERT INTO models_role_moves (workspace_id)
  SELECT DISTINCT workspace_id FROM models_uses
  WHERE workspace_id IS NOT NULL
  ON CONFLICT (workspace_id) DO NOTHING;
`;

const reasoningEffortColumns = `
  ALTER TABLE models_role_bindings ADD COLUMN reasoning_effort TEXT;
  ALTER TABLE models_uses ADD COLUMN reasoning_effort TEXT;
`;

export const modelsMigrations: Migration[] = [
  { id: 14, name: "connections, models, uses and usage of models", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // Speech is counted in seconds of audio (V1; docs/design/voice-input.md, section 4).
  { id: 161, name: "the seconds of audio of a call", sqlite: "ALTER TABLE models_usage ADD COLUMN audio_seconds REAL;", postgres: "ALTER TABLE models_usage ADD COLUMN audio_seconds DOUBLE PRECISION;" },
  { id: 178, name: "AI features an administrator turns on, and the organizations whose features are kept on", sqlite: features("INTEGER"), postgres: features("BIGINT") },
  // Whose cost each call is, and the outside app it came through (AP7, AGP-073). Calls kept before are the inside
  // agent's by the uses Copilot had then, and a workspace service otherwise; none recorded an app.
  { id: 266, name: "whose cost a call of a model is, and the app it came through", sqlite: meters, postgres: meters },
  { id: 295, name: "model provider retry deadlines survive a worker restart", sqlite: "ALTER TABLE models_models ADD COLUMN retry_at INTEGER", postgres: "ALTER TABLE models_models ADD COLUMN retry_at BIGINT" },
  { id: 314, name: "atomic monthly model budget reservations", sqlite: budgetTables("INTEGER"), postgres: budgetTables("BIGINT") },
  { id: 349, name: "per-person AI usage allowance tracking on usage and reservations", sqlite: allowanceColumns, postgres: allowanceColumns },
  // Per-meeting and per-space model metering and budget caps (AX6, AGH-031).
  { id: 425, name: "per-meeting and per-space metering and budget caps", sqlite: placeColumns, postgres: placeColumns },
  // Part R (BP61): per-organization model role bindings, use role-following metadata, and data-preserving upgrade seed.
  { id: 650, name: "per-organization model role bindings (Part R, BP61)", sqlite: roleBindingsTable("INTEGER"), postgres: roleBindingsTable("BIGINT") },
  { id: 651, name: "use role-following and override metadata columns (Part R, BP61)", sqlite: useRoleColumns("INTEGER"), postgres: useRoleColumns("BIGINT") },
  { id: 652, name: "seed model role bindings from defaults and queue upgrade reconciliation (Part R, BP61)", sqlite: roleMovesSeed, postgres: roleMovesSeed },
  // Onboarding redesign: configurable reasoning effort per model role binding and per model use override.
  { id: 699, name: "reasoning effort columns on model role bindings and uses", sqlite: reasoningEffortColumns, postgres: reasoningEffortColumns },
];

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);
const parsed = <T>(value: string | null): T | undefined => value === null ? undefined : JSON.parse(value) as T;
const number = (value: number | string | null) => value === null ? undefined : Number(value);

export interface ConnectionRow {
  id: string; name: string; preset: string; address: string | null; key_ref: string | null; region: string | null; private: number | boolean;
  limits: string; enabled: number | boolean; health: string | null; version: number; created_at: number; changed_at: number; changed_by: string;
}
export const connectionValues = (entry: ModelConnection) => [
  entry.id, entry.name, entry.preset, entry.address ?? null, entry.keyRef ?? null, entry.region ?? null, entry.private ? 1 : 0, JSON.stringify(entry.limits),
  entry.enabled ? 1 : 0, json(entry.health), entry.version, entry.createdAt, entry.changedAt, entry.changedBy,
];
export const connectionRow = (row: ConnectionRow): ModelConnection => ({
  id: row.id, name: row.name, preset: row.preset, ...(row.address !== null ? { address: row.address } : {}), ...(row.key_ref !== null ? { keyRef: row.key_ref } : {}),
  ...(row.region !== null ? { region: row.region } : {}), private: Boolean(row.private), limits: JSON.parse(row.limits), enabled: Boolean(row.enabled),
  ...(row.health !== null ? { health: parsed<ConnectionHealth>(row.health)! } : {}), version: Number(row.version),
  createdAt: Number(row.created_at), changedAt: Number(row.changed_at), changedBy: row.changed_by,
});

export interface ModelRow {
  retry_at: number | string | null;
  connection_id: string; model: string; name: string; capabilities: string; corrected: number | boolean; context_length: number | null; price: string | null; enabled: number | boolean;
}
export const modelValues = (entry: ModelEntry) => [
  entry.connection, entry.model, entry.name, JSON.stringify(entry.capabilities), entry.corrected ? 1 : 0, entry.contextLength ?? null, json(entry.price), entry.enabled ? 1 : 0,
];
export const modelRow = (row: ModelRow): ModelEntry => ({
  ...(row.retry_at != null ? { restingUntil: Number(row.retry_at) } : {}),
  connection: row.connection_id, model: row.model, name: row.name, capabilities: JSON.parse(row.capabilities) as ModelCapability[], corrected: Boolean(row.corrected),
  ...(row.context_length !== null ? { contextLength: Number(row.context_length) } : {}), ...(row.price !== null ? { price: JSON.parse(row.price) } : {}),
  enabled: Boolean(row.enabled),
});

export interface DefaultRow { kind: string; connection_id: string; model: string; changed_at: number; changed_by: string }
export const defaultValues = (entry: KindDefault) => [entry.kind, entry.model.connection, entry.model.model, entry.changedAt, entry.changedBy];
export const defaultRow = (row: DefaultRow): KindDefault => ({
  kind: row.kind as ModelKind, model: { connection: row.connection_id, model: row.model }, changedAt: Number(row.changed_at), changedBy: row.changed_by,
});

export interface RoleBindingRow {
  workspace_id: string;
  role_kind: string;
  connection_id: string | null;
  model_id: string | null;
  fallback_connection_id: string | null;
  fallback_model_id: string | null;
  reasoning_effort?: string | null;
  version: number;
  updated_by: string;
  updated_at: number | string;
}
export const roleBindingValues = (entry: ModelRoleBinding) => [
  entry.workspace,
  entry.role,
  entry.model?.connection ?? null,
  entry.model?.model ?? null,
  entry.fallback?.connection ?? null,
  entry.fallback?.model ?? null,
  entry.reasoningEffort ?? null,
  entry.version,
  entry.updatedBy,
  entry.updatedAt,
];
export const roleBindingRow = (row: RoleBindingRow): ModelRoleBinding => ({
  workspace: row.workspace_id,
  role: row.role_kind as ModelKind,
  ...(row.connection_id !== null && row.model_id !== null ? { model: { connection: row.connection_id, model: row.model_id } } : {}),
  ...(row.fallback_connection_id !== null && row.fallback_model_id !== null ? { fallback: { connection: row.fallback_connection_id, model: row.fallback_model_id } } : {}),
  ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort as ReasoningEffort } : {}),
  version: Number(row.version),
  updatedBy: row.updated_by,
  updatedAt: Number(row.updated_at),
});

export interface UseUsageSummaryRow {
  use_id: string;
  calls: number | string;
  cost_micros: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
}
export const usageSummaryOfRows = (rows: UseUsageSummaryRow[]): Record<string, UseUsageSummary> =>
  Object.fromEntries(rows.map((row) => [row.use_id, {
    calls: Number(row.calls),
    costMicros: Number(row.cost_micros),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
  }]));

export interface UseRow {
  workspace_id: string; use_id: string; enabled: number | boolean; model: string | null; fallbacks: string;
  follows_role?: number | boolean; override_reason?: string | null; override_by?: string | null; override_at?: number | string | null;
  reasoning_effort?: string | null;
  version: number; changed_at: number | string; changed_by: string;
}
export const useValues = (entry: UseSetting) => [
  entry.workspace, entry.use, entry.enabled ? 1 : 0, json(entry.model), JSON.stringify(entry.fallbacks),
  entry.followsRole ? 1 : 0, entry.overrideReason ?? null, entry.overrideBy ?? null, entry.overrideAt ?? null,
  entry.reasoningEffort ?? null,
  entry.version, entry.changedAt, entry.changedBy,
];
export const useRow = (row: UseRow): UseSetting => ({
  workspace: row.workspace_id, use: row.use_id, enabled: Boolean(row.enabled),
  ...(Boolean(row.follows_role) ? { followsRole: true } : {}),
  ...(row.model !== null ? { model: parsed<ModelRef>(row.model)! } : {}),
  fallbacks: JSON.parse(row.fallbacks) as ModelRef[],
  ...(row.override_reason !== null && row.override_reason !== undefined ? { overrideReason: row.override_reason } : {}),
  ...(row.override_by !== null && row.override_by !== undefined ? { overrideBy: row.override_by } : {}),
  ...(row.override_at !== null && row.override_at !== undefined ? { overrideAt: Number(row.override_at) } : {}),
  ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort as ReasoningEffort } : {}),
  version: Number(row.version), changedAt: Number(row.changed_at), changedBy: row.changed_by,
});

export interface UsageRow {
  id: string; workspace_id: string; at: number; actor: string; module: string; use_id: string; connection_id: string; model: string; operation: string;
  input_tokens: number | null; output_tokens: number | null; cost_micros: number | string | null; duration_ms: number; outcome: string; detail: string | null;
  request_id: string; attempt: number; audio_seconds?: number | string | null; meter: string; app: string | null; allowance?: string | null;
  place_type?: string | null; place_id?: string | null;
}
export const usageValues = (entry: UsageRecord) => [
  entry.id, entry.workspace, entry.at, JSON.stringify(entry.actor), entry.module, entry.use, entry.connection, entry.model, entry.operation,
  entry.inputTokens ?? null, entry.outputTokens ?? null, entry.costMicros ?? null, entry.durationMs, entry.outcome, entry.detail ?? null, entry.requestId, entry.attempt, checkedAudioSeconds(entry.audioSeconds) ?? null,
  entry.meter, json(entry.app), entry.allowance ?? null, entry.place?.type ?? null, entry.place?.id ?? null,
];
export const usageRow = (row: UsageRow): UsageRecord => ({
  id: row.id, workspace: row.workspace_id, at: Number(row.at), actor: JSON.parse(row.actor) as Actor, module: row.module, use: row.use_id,
  connection: row.connection_id, model: row.model, operation: row.operation as UsageRecord["operation"],
  ...(row.input_tokens !== null ? { inputTokens: Number(row.input_tokens) } : {}), ...(row.output_tokens !== null ? { outputTokens: Number(row.output_tokens) } : {}),
  ...(row.cost_micros !== null ? { costMicros: number(row.cost_micros) } : {}), durationMs: Number(row.duration_ms), outcome: row.outcome as UsageOutcome,
  ...(row.detail !== null ? { detail: row.detail } : {}), requestId: row.request_id, attempt: Number(row.attempt),
  ...(row.audio_seconds !== null && row.audio_seconds !== undefined ? { audioSeconds: Number(row.audio_seconds) } : {}),
  meter: row.meter as ModelMeter,
  ...(row.place_type && row.place_id ? { place: { type: row.place_type as UsagePlace["type"], id: row.place_id } } : {}),
  ...(row.app !== null ? { app: parsed<{ id: string; name: string }>(row.app)! } : {}),
  ...(row.allowance !== null && row.allowance !== undefined ? { allowance: row.allowance as ModelAllowance } : {}),
});

export interface FeatureRow { workspace_id: string; feature_id: string; enabled: number | boolean; noticed: number | boolean; version: number; changed_at: number | string; changed_by: string }
export const featureValues = (entry: FeatureSetting) => [entry.workspace, entry.feature, entry.enabled ? 1 : 0, entry.noticed ? 1 : 0, entry.version, entry.changedAt, entry.changedBy];
export const featureRow = (row: FeatureRow): FeatureSetting => ({
  workspace: row.workspace_id, feature: row.feature_id, enabled: Boolean(row.enabled), noticed: Boolean(row.noticed), version: Number(row.version),
  changedAt: Number(row.changed_at), changedBy: row.changed_by,
});
export interface ArrivalRow { feature_id: string; arrived_at: number | string; announced: number | boolean }
export const arrivalValues = (entry: FeatureArrival) => [entry.feature, entry.arrivedAt, entry.announced ? 1 : 0];
export const arrivalRow = (row: ArrivalRow): FeatureArrival => ({ feature: row.feature_id, arrivedAt: Number(row.arrived_at), announced: Boolean(row.announced) });

export interface BudgetRow {
  id: string; workspace_id: string; month_at: number | string; actor_id: string; meter: ModelMeter;
  reserved_at: number | string; expires_at: number | string; estimate_micros: number | string; allowance?: string | null;
  place_type?: string | null; place_id?: string | null;
}
export const budgetColumns = "id, workspace_id, month_at, actor_id, meter, reserved_at, expires_at, estimate_micros, allowance, place_type, place_id";
export const budgetValues = (hold: ModelBudgetReservation) =>
  [hold.id, hold.workspace, hold.month, hold.actor, hold.meter, hold.at, hold.expiresAt, hold.estimateMicros, hold.allowance ?? null, hold.place?.type ?? null, hold.place?.id ?? null];
export const budgetOfRow = (row: BudgetRow): ModelBudgetReservation => ({
  id: row.id, workspace: row.workspace_id, month: Number(row.month_at), actor: row.actor_id, meter: row.meter,
  at: Number(row.reserved_at), expiresAt: Number(row.expires_at), estimateMicros: Number(row.estimate_micros),
  ...(row.allowance !== null && row.allowance !== undefined ? { allowance: row.allowance as ModelAllowance } : {}),
  ...(row.place_type && row.place_id ? { place: { type: row.place_type as UsagePlace["type"], id: row.place_id } } : {}),
});

export const budgetUsageColumns = "id, workspace_id, at, actor, module, use_id, connection_id, model, operation, input_tokens, output_tokens, cost_micros, duration_ms, outcome, detail, request_id, attempt, audio_seconds, meter, app, allowance, place_type, place_id";
export type TotalsRow = { [K in keyof ModelBudgetTotals]: number | string };
export const totalsOfRow = (row: TotalsRow): ModelBudgetTotals => ({
  organization: Number(row.organization), person: Number(row.person), line: Number(row.line), place: Number(row.place), replay: Number(row.replay),
});

/** The same period and ownership filters for paid usage and still-live estimates on both databases. */
export function budgetTotalsSql(engine: "sqlite" | "postgres") {
  const actorId = engine === "sqlite" ? "json_extract(actor, '$.id')" : "actor::json->>'id'";
  let slot = 0;
  const sql = `SELECT COALESCE(SUM(CASE WHEN meter <> 'replay' THEN amount ELSE 0 END), 0) AS organization,
      COALESCE(SUM(CASE WHEN actor_id = ? AND meter <> 'replay' THEN amount ELSE 0 END), 0) AS person,
      COALESCE(SUM(CASE WHEN actor_id = ? AND meter IN (?, ?, ?) THEN amount ELSE 0 END), 0) AS line,
      COALESCE(SUM(CASE WHEN place_type = ? AND place_id = ? THEN amount ELSE 0 END), 0) AS place,
      COALESCE(SUM(CASE WHEN meter = 'replay' THEN amount ELSE 0 END), 0) AS replay
    FROM (SELECT cost_micros AS amount, ${actorId} AS actor_id, meter, place_type, place_id FROM models_usage WHERE workspace_id = ? AND at >= ? AND at < ?
      UNION ALL SELECT estimate_micros AS amount, actor_id, meter, place_type, place_id FROM models_budget_reservations WHERE workspace_id = ? AND month_at = ? AND expires_at > ?) charges`;
  return engine === "sqlite" ? sql : sql.replaceAll("?", () => "$" + ++slot);
}
export function totalsArguments(hold: ModelBudgetReservation) {
  const end = new Date(hold.month);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const pool = linePoolMeters(hold.meter);
  const [m1, m2, m3] = [pool[0], pool[1] ?? pool[0], pool[2] ?? pool[0]];
  return [hold.actor, hold.actor, m1, m2, m3, hold.place?.type ?? "", hold.place?.id ?? "", hold.workspace, hold.month, end.getTime(), hold.workspace, hold.month, hold.at];
}

/** Counts completed usage plus live reservations for one person's allowance during [periodStart, periodEnd). */
export function allowanceUsedSql(engine: "sqlite" | "postgres") {
  const actorId = engine === "sqlite" ? "json_extract(actor, '$.id')" : "actor::json->>'id'";
  let slot = 0;
  const sql = `SELECT (
      SELECT COUNT(*) FROM models_usage
      WHERE workspace_id = ? AND ${actorId} = ? AND allowance = ? AND outcome = 'done' AND at >= ? AND at < ?
    ) + (
      SELECT COUNT(*) FROM models_budget_reservations
      WHERE workspace_id = ? AND actor_id = ? AND allowance = ? AND reserved_at >= ? AND reserved_at < ? AND expires_at > ?
    ) AS used`;
  return engine === "sqlite" ? sql : sql.replaceAll("?", () => "$" + ++slot);
}
export const allowanceUsedArguments = (workspace: string, actor: string, allowance: ModelAllowance, periodStart: number, periodEnd: number, now: number) =>
  [workspace, actor, allowance, periodStart, periodEnd, workspace, actor, allowance, periodStart, periodEnd, now];
