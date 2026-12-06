import type { StoredIncomingWebhook } from "@open-workspace/automation-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP52 Step C — Incoming-Webhook Flow Starter (2026-12-06 supplement section C.5, Issue #1201, migration 615):
 * - `automation_incoming_webhooks`: unique unauthenticated HTTP endpoints bound to flows, with sealed
 *   HMAC signing secrets (`secret_ref`), configurable Standard Webhooks or provider HMAC settings,
 *   declared payload JSON Schema, streaming body-size & per-minute rate limits, and strict execution
 *   identity (`owner` or explicitly authorized `service_account`).
 * - `automation_incoming_webhook_replays`: TTL-pruned replay-id deduplication table (for Standard Webhooks
 *   `webhook-id` and optional provider delivery IDs).
 *
 * Every table cascades transitively on delete from `workspaces (id)`.
 */

const tables = (big: string) => `
  CREATE TABLE automation_incoming_webhooks (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    token TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    previous_secret_ref TEXT,
    previous_secret_until ${big},
    hmac_mode TEXT NOT NULL CHECK (hmac_mode IN ('standard_webhooks', 'provider_hmac')),
    hmac_config_json TEXT NOT NULL DEFAULT '{}',
    payload_schema_json TEXT NOT NULL DEFAULT '{"type":"object"}',
    max_body_bytes INTEGER NOT NULL DEFAULT 262144,
    rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
    run_as_kind TEXT NOT NULL CHECK (run_as_kind IN ('owner', 'service_account')),
    run_as_id TEXT NOT NULL,
    run_as_name TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    rotated_at ${big},
    last_triggered_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (token_hash)
  );
  CREATE INDEX automation_incoming_webhooks_flow ON automation_incoming_webhooks (workspace_id, flow_id);

  CREATE TABLE automation_incoming_webhook_replays (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    webhook_id TEXT NOT NULL,
    replay_id TEXT NOT NULL,
    received_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, webhook_id, replay_id),
    FOREIGN KEY (workspace_id, webhook_id) REFERENCES automation_incoming_webhooks (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX automation_incoming_webhook_replays_expires ON automation_incoming_webhook_replays (expires_at);
`;

export const incomingWebhooksMigration: Migration = {
  id: 615,
  name: "flows incoming webhooks: signed HTTP webhook starters and replay protection (BP52 Step C)",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

/** Ordered so parent table copies before child replay table during SQLite -> PostgreSQL move. */
export const incomingWebhooksTables = [
  "automation_incoming_webhooks",
  "automation_incoming_webhook_replays",
] as const;

export interface IncomingWebhookRow {
  workspace_id: string;
  id: string;
  flow_id: string;
  token: string;
  token_hash: string;
  secret_ref: string;
  previous_secret_ref: string | null;
  previous_secret_until: number | string | null;
  hmac_mode: string;
  hmac_config_json: string;
  payload_schema_json: string;
  max_body_bytes: number | string;
  rate_limit_per_minute: number | string;
  run_as_kind: string;
  run_as_id: string;
  run_as_name: string;
  enabled: number | boolean;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  rotated_at: number | string | null;
  last_triggered_at: number | string | null;
}

export const incomingWebhookColumns = [
  "workspace_id", "id", "flow_id", "token", "token_hash", "secret_ref", "previous_secret_ref", "previous_secret_until",
  "hmac_mode", "hmac_config_json", "payload_schema_json", "max_body_bytes", "rate_limit_per_minute",
  "run_as_kind", "run_as_id", "run_as_name", "enabled", "created_by", "created_at", "updated_at",
  "rotated_at", "last_triggered_at",
].join(", ");

export const incomingWebhookValues = (entry: StoredIncomingWebhook) => [
  entry.workspace, entry.id, entry.flowId, entry.token, entry.tokenHash, entry.secretRef,
  entry.previousSecretRef ?? null, entry.previousSecretUntil ?? null,
  entry.hmacMode, JSON.stringify(entry.hmacConfig ?? {}), JSON.stringify(entry.payloadSchema ?? { type: "object" }),
  entry.maxBodyBytes, entry.rateLimitPerMinute,
  entry.runAsKind, entry.runAsId, entry.runAsName, entry.enabled ? 1 : 0,
  entry.createdBy, entry.createdAt, entry.updatedAt, entry.rotatedAt ?? null, entry.lastTriggeredAt ?? null,
];

export const incomingWebhookFromRow = (row: IncomingWebhookRow): StoredIncomingWebhook => ({
  workspace: row.workspace_id,
  id: row.id,
  flowId: row.flow_id,
  token: row.token,
  tokenHash: row.token_hash,
  secretRef: row.secret_ref,
  ...(row.previous_secret_ref ? { previousSecretRef: row.previous_secret_ref } : {}),
  ...(row.previous_secret_until !== null ? { previousSecretUntil: Number(row.previous_secret_until) } : {}),
  hmacMode: row.hmac_mode as StoredIncomingWebhook["hmacMode"],
  hmacConfig: JSON.parse(row.hmac_config_json),
  payloadSchema: JSON.parse(row.payload_schema_json),
  maxBodyBytes: Number(row.max_body_bytes),
  rateLimitPerMinute: Number(row.rate_limit_per_minute),
  runAsKind: row.run_as_kind as StoredIncomingWebhook["runAsKind"],
  runAsId: row.run_as_id,
  runAsName: row.run_as_name,
  enabled: Boolean(row.enabled),
  createdBy: row.created_by,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  ...(row.rotated_at !== null ? { rotatedAt: Number(row.rotated_at) } : {}),
  ...(row.last_triggered_at !== null ? { lastTriggeredAt: Number(row.last_triggered_at) } : {}),
});
