import type {
  LegalHold, LegalHoldState, RetentionAction, RetentionApp, RetentionRule,
} from "@open-workspace/core/retention";
import type { Migration } from "./migration.ts";

/*
 * Organization retention rules and legal holds (BP21; RET-001 to RET-004), migration 450.
 * Both tables are strictly scoped by workspace_id with ON DELETE CASCADE from workspaces(id).
 */

const tables = (time: string) => `
  CREATE TABLE workspace_retention_rules (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    app TEXT NOT NULL,
    name TEXT NOT NULL,
    retention_days INTEGER NOT NULL,
    action TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    scope TEXT,
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_workspace_retention_rules_app ON workspace_retention_rules (workspace_id, app, enabled);

  CREATE TABLE workspace_legal_holds (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    app TEXT NOT NULL,
    target_users TEXT NOT NULL,
    target_resources TEXT NOT NULL,
    reason TEXT NOT NULL,
    state TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    released_by TEXT,
    released_at ${time},
    release_reason TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_workspace_legal_holds_state ON workspace_legal_holds (workspace_id, state, app);
`;

export const retentionMigration: Migration = {
  id: 450,
  name: "retention rules and legal holds",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

export const retentionTables = ["workspace_retention_rules", "workspace_legal_holds"] as const;

export interface RetentionRuleRow {
  workspace_id: string;
  id: string;
  app: string;
  name: string;
  retention_days: number;
  action: string;
  enabled: number;
  scope: string | null;
  created_by: string;
  created_at: number | string;
  updated_by: string;
  updated_at: number | string;
}

export interface LegalHoldRow {
  workspace_id: string;
  id: string;
  name: string;
  app: string;
  target_users: string;
  target_resources: string;
  reason: string;
  state: string;
  created_by: string;
  created_at: number | string;
  released_by: string | null;
  released_at: number | string | null;
  release_reason: string | null;
}

export function retentionRuleOf(row: RetentionRuleRow): RetentionRule {
  return {
    id: row.id,
    workspace: row.workspace_id,
    app: row.app as RetentionApp,
    name: row.name,
    retentionDays: Number(row.retention_days),
    action: row.action as RetentionAction,
    enabled: Number(row.enabled) !== 0,
    ...(row.scope ? { scope: row.scope } : {}),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

export function legalHoldOf(row: LegalHoldRow): LegalHold {
  const targetUsers = JSON.parse(row.target_users) as string[];
  const targetResources = JSON.parse(row.target_resources) as string[];
  return {
    id: row.id,
    workspace: row.workspace_id,
    name: row.name,
    app: row.app as RetentionApp,
    ...(targetUsers.length > 0 ? { targetUsers } : {}),
    ...(targetResources.length > 0 ? { targetResources } : {}),
    reason: row.reason,
    state: row.state as LegalHoldState,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    ...(row.released_by ? { releasedBy: row.released_by } : {}),
    ...(row.released_at !== null && row.released_at !== undefined ? { releasedAt: Number(row.released_at) } : {}),
    ...(row.release_reason ? { releaseReason: row.release_reason } : {}),
  };
}

export const retentionRuleColumns = "workspace_id, id, app, name, retention_days, action, enabled, scope, created_by, created_at, updated_by, updated_at";

export function retentionRuleValues(rule: RetentionRule) {
  return [
    rule.workspace,
    rule.id,
    rule.app,
    rule.name,
    rule.retentionDays,
    rule.action,
    rule.enabled ? 1 : 0,
    rule.scope ?? null,
    rule.createdBy,
    rule.createdAt,
    rule.updatedBy,
    rule.updatedAt,
  ];
}

export const legalHoldColumns = "workspace_id, id, name, app, target_users, target_resources, reason, state, created_by, created_at, released_by, released_at, release_reason";

export function legalHoldValues(hold: LegalHold) {
  return [
    hold.workspace,
    hold.id,
    hold.name,
    hold.app,
    JSON.stringify(hold.targetUsers ?? []),
    JSON.stringify(hold.targetResources ?? []),
    hold.reason,
    hold.state,
    hold.createdBy,
    hold.createdAt,
    hold.releasedBy ?? null,
    hold.releasedAt ?? null,
    hold.releaseReason ?? null,
  ];
}
