import type {
  AgentDecisionMode,
  DecisionRightsCondition,
  DecisionRightsSubject,
  DecisionType,
} from "@open-workspace/core/project-records";
import type {
  AgentDecisionUsageMode,
  DecisionRightsRepository,
  StoredAgentDecisionDelegation,
  StoredAgentDecisionUsage,
  StoredDecisionRightsRule,
} from "@open-workspace/authorization-server/decision-rights-repository";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP74: Decision Rights in Unified Authorization & Agents Deciding Within Delegation
 * (Z.3, Z.3a, ADR 0076, ADR 0086; migrations 720–721, strictly additive).
 *
 * Every table references `workspaces (id) ON DELETE CASCADE` and runs identically on
 * SQLite and PostgreSQL, with atomic daily-cap counter updates immune to concurrent races.
 */

const migration720 = (big: string) => `
  CREATE TABLE authorization_decision_rights_rules (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_type_id TEXT NOT NULL,
    name TEXT,
    description TEXT,
    priority INTEGER NOT NULL DEFAULT 100,
    department_id TEXT,
    include_descendants INTEGER NOT NULL DEFAULT 1,
    condition_json TEXT NOT NULL,
    deciders_json TEXT NOT NULL,
    consulted_json TEXT NOT NULL,
    informed_json TEXT NOT NULL,
    driver_json TEXT,
    agent_decision TEXT NOT NULL DEFAULT 'not_allowed' CHECK (agent_decision IN ('not_allowed', 'with_review', 'without_review')),
    agent_without_review_limits_json TEXT,
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX auth_decision_rights_rules_type
    ON authorization_decision_rights_rules (workspace_id, decision_type_id, priority ASC, id ASC);
  CREATE INDEX auth_decision_rights_rules_dept
    ON authorization_decision_rights_rules (workspace_id, department_id);
`;

const migration721 = (big: string, real: string) => `
  CREATE TABLE authorization_agent_decision_caps (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL,
    day_key TEXT NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, scope_key, day_key)
  );

  CREATE TABLE authorization_agent_decision_usage (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    decision_type_id TEXT NOT NULL,
    rule_id TEXT,
    scope_key TEXT NOT NULL,
    day_key TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('with_review', 'without_review', 'recommended_only', 'refused_outside_content')),
    agent_id TEXT NOT NULL,
    delegating_user_id TEXT NOT NULL,
    delegation_id TEXT,
    amount ${real},
    currency TEXT,
    metadata_json TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX auth_agent_decision_usage_day
    ON authorization_agent_decision_usage (workspace_id, decision_type_id, day_key, created_at DESC);
  CREATE INDEX auth_agent_decision_usage_decision
    ON authorization_agent_decision_usage (workspace_id, decision_id);

  CREATE TABLE authorization_agent_decision_delegations (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    delegating_user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    oauth_grant_id TEXT,
    appointment_id TEXT,
    org_role_id TEXT,
    decision_type_id TEXT NOT NULL,
    department_id TEXT,
    max_amount ${real},
    currency TEXT,
    field_limits_json TEXT,
    allow_without_review INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
    expires_at ${big},
    revoked_at ${big},
    revoked_by TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX auth_agent_decision_delegations_user
    ON authorization_agent_decision_delegations (workspace_id, delegating_user_id, status);
  CREATE INDEX auth_agent_decision_delegations_agent
    ON authorization_agent_decision_delegations (workspace_id, agent_id, decision_type_id, status);
`;

export const decisionRightsMigrations: Migration[] = [
  {
    id: 720,
    name: "authorization_decision_rights_rules",
    sqlite: migration720("INTEGER"),
    postgres: migration720("BIGINT"),
  },
  {
    id: 721,
    name: "authorization_agent_decision_usage_and_delegations",
    sqlite: migration721("INTEGER", "REAL"),
    postgres: migration721("BIGINT", "DOUBLE PRECISION"),
  },
];

export const decisionRightsTables = [
  "authorization_decision_rights_rules",
  "authorization_agent_decision_caps",
  "authorization_agent_decision_usage",
  "authorization_agent_decision_delegations",
] as const;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface RuleRow {
  id: string;
  workspace_id: string;
  decision_type_id: string;
  name: string | null;
  description: string | null;
  priority: number;
  department_id: string | null;
  include_descendants: number;
  condition_json: string;
  deciders_json: string;
  consulted_json: string;
  informed_json: string;
  driver_json: string | null;
  agent_decision: string;
  agent_without_review_limits_json: string | null;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
  version: number;
}

interface UsageRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  decision_type_id: string;
  rule_id: string | null;
  scope_key: string;
  day_key: string;
  mode: string;
  agent_id: string;
  delegating_user_id: string;
  delegation_id: string | null;
  amount: number | null;
  currency: string | null;
  metadata_json: string | null;
  created_at: number;
}

interface DelegationRow {
  id: string;
  workspace_id: string;
  delegating_user_id: string;
  agent_id: string;
  oauth_grant_id: string | null;
  appointment_id: string | null;
  org_role_id: string | null;
  decision_type_id: string;
  department_id: string | null;
  max_amount: number | null;
  currency: string | null;
  field_limits_json: string | null;
  allow_without_review: number;
  status: string;
  expires_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function ruleFromRow(row: RuleRow): StoredDecisionRightsRule {
  const limits = row.agent_without_review_limits_json
    ? parseJson<DecisionType["agentWithoutReviewLimits"]>(row.agent_without_review_limits_json, undefined)
    : undefined;
  const driver = row.driver_json
    ? parseJson<DecisionRightsSubject | undefined>(row.driver_json, undefined)
    : undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionTypeId: row.decision_type_id,
    ...(row.name ? { name: row.name } : {}),
    ...(row.description ? { description: row.description } : {}),
    priority: Number(row.priority),
    departmentId: row.department_id,
    includeDescendants: Number(row.include_descendants) !== 0,
    condition: parseJson<DecisionRightsCondition>(row.condition_json, {}),
    deciders: parseJson<DecisionRightsSubject[]>(row.deciders_json, []),
    consulted: parseJson<DecisionRightsSubject[]>(row.consulted_json, []),
    informed: parseJson<DecisionRightsSubject[]>(row.informed_json, []),
    ...(driver ? { driver } : {}),
    agentDecision: row.agent_decision as AgentDecisionMode,
    ...(limits ? { agentWithoutReviewLimits: limits } : {}),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function ruleValues(rule: StoredDecisionRightsRule): unknown[] {
  return [
    rule.id,
    rule.workspaceId,
    rule.decisionTypeId,
    rule.name ?? null,
    rule.description ?? null,
    rule.priority,
    rule.departmentId,
    rule.includeDescendants ? 1 : 0,
    JSON.stringify(rule.condition),
    JSON.stringify(rule.deciders),
    JSON.stringify(rule.consulted),
    JSON.stringify(rule.informed),
    rule.driver ? JSON.stringify(rule.driver) : null,
    rule.agentDecision,
    rule.agentWithoutReviewLimits ? JSON.stringify(rule.agentWithoutReviewLimits) : null,
    rule.createdBy,
    rule.updatedBy,
    rule.createdAt,
    rule.updatedAt,
    rule.version,
  ];
}

function usageFromRow(row: UsageRow): StoredAgentDecisionUsage {
  const metadata = row.metadata_json
    ? parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined)
    : undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    decisionTypeId: row.decision_type_id,
    ...(row.rule_id ? { ruleId: row.rule_id } : {}),
    scopeKey: row.scope_key,
    dayKey: row.day_key,
    mode: row.mode as AgentDecisionUsageMode,
    agentId: row.agent_id,
    delegatingUserId: row.delegating_user_id,
    ...(row.delegation_id ? { delegationId: row.delegation_id } : {}),
    ...(row.amount !== null && row.amount !== undefined ? { amount: Number(row.amount) } : {}),
    ...(row.currency ? { currency: row.currency } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: Number(row.created_at),
  };
}

function usageValues(usage: StoredAgentDecisionUsage): unknown[] {
  return [
    usage.id,
    usage.workspaceId,
    usage.decisionId,
    usage.decisionTypeId,
    usage.ruleId ?? null,
    usage.scopeKey,
    usage.dayKey,
    usage.mode,
    usage.agentId,
    usage.delegatingUserId,
    usage.delegationId ?? null,
    usage.amount ?? null,
    usage.currency ?? null,
    usage.metadata ? JSON.stringify(usage.metadata) : null,
    usage.createdAt,
  ];
}

function delegationFromRow(row: DelegationRow): StoredAgentDecisionDelegation {
  const fieldLimits = row.field_limits_json
    ? parseJson<Record<string, unknown> | undefined>(row.field_limits_json, undefined)
    : undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    delegatingUserId: row.delegating_user_id,
    agentId: row.agent_id,
    ...(row.oauth_grant_id ? { oauthGrantId: row.oauth_grant_id } : {}),
    ...(row.appointment_id ? { appointmentId: row.appointment_id } : {}),
    ...(row.org_role_id ? { orgRoleId: row.org_role_id } : {}),
    decisionTypeId: row.decision_type_id,
    departmentId: row.department_id,
    ...(row.max_amount !== null && row.max_amount !== undefined ? { maxAmount: Number(row.max_amount) } : {}),
    ...(row.currency ? { currency: row.currency } : {}),
    ...(fieldLimits ? { fieldLimits } : {}),
    allowWithoutReview: Number(row.allow_without_review) !== 0,
    status: row.status as StoredAgentDecisionDelegation["status"],
    ...(row.expires_at !== null && row.expires_at !== undefined ? { expiresAt: Number(row.expires_at) } : {}),
    ...(row.revoked_at !== null && row.revoked_at !== undefined ? { revokedAt: Number(row.revoked_at) } : {}),
    ...(row.revoked_by ? { revokedBy: row.revoked_by } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

function delegationValues(d: StoredAgentDecisionDelegation): unknown[] {
  return [
    d.id,
    d.workspaceId,
    d.delegatingUserId,
    d.agentId,
    d.oauthGrantId ?? null,
    d.appointmentId ?? null,
    d.orgRoleId ?? null,
    d.decisionTypeId,
    d.departmentId,
    d.maxAmount ?? null,
    d.currency ?? null,
    d.fieldLimits ? JSON.stringify(d.fieldLimits) : null,
    d.allowWithoutReview ? 1 : 0,
    d.status,
    d.expiresAt ?? null,
    d.revokedAt ?? null,
    d.revokedBy ?? null,
    d.createdAt,
    d.updatedAt,
    d.version,
  ];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function sqliteDecisionRights(database: SqliteDatabase): DecisionRightsRepository {
  const sql = (text: string) => database.prepare(text);

  const getRule = sql("SELECT * FROM authorization_decision_rights_rules WHERE workspace_id = ? AND id = ?");
  const putRule = sql(`INSERT INTO authorization_decision_rights_rules (
      id, workspace_id, decision_type_id, name, description, priority, department_id,
      include_descendants, condition_json, deciders_json, consulted_json, informed_json,
      driver_json, agent_decision, agent_without_review_limits_json, created_by, updated_by,
      created_at, updated_at, version
    ) VALUES (${marks(20)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      decision_type_id = excluded.decision_type_id, name = excluded.name, description = excluded.description,
      priority = excluded.priority, department_id = excluded.department_id,
      include_descendants = excluded.include_descendants, condition_json = excluded.condition_json,
      deciders_json = excluded.deciders_json, consulted_json = excluded.consulted_json,
      informed_json = excluded.informed_json, driver_json = excluded.driver_json,
      agent_decision = excluded.agent_decision,
      agent_without_review_limits_json = excluded.agent_without_review_limits_json,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at, version = excluded.version`);
  const deleteRule = sql("DELETE FROM authorization_decision_rights_rules WHERE workspace_id = ? AND id = ?");

  const ensureCapRow = sql(`INSERT OR IGNORE INTO authorization_agent_decision_caps (
      workspace_id, scope_key, day_key, used_count, updated_at
    ) VALUES (?, ?, ?, 0, ?)`);
  const incrementCap = sql(`UPDATE authorization_agent_decision_caps
    SET used_count = used_count + 1, updated_at = ?
    WHERE workspace_id = ? AND scope_key = ? AND day_key = ? AND used_count < ?`);
  const decrementCap = sql(`UPDATE authorization_agent_decision_caps
    SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END, updated_at = ?
    WHERE workspace_id = ? AND scope_key = ? AND day_key = ?`);
  const deleteUsage = sql("DELETE FROM authorization_agent_decision_usage WHERE workspace_id = ? AND id = ?");
  const readCap = sql("SELECT used_count FROM authorization_agent_decision_caps WHERE workspace_id = ? AND scope_key = ? AND day_key = ?");
  const insertUsage = sql(`INSERT INTO authorization_agent_decision_usage (
      id, workspace_id, decision_id, decision_type_id, rule_id, scope_key, day_key,
      mode, agent_id, delegating_user_id, delegation_id, amount, currency, metadata_json, created_at
    ) VALUES (${marks(15)})`);

  const putDelegation = sql(`INSERT INTO authorization_agent_decision_delegations (
      id, workspace_id, delegating_user_id, agent_id, oauth_grant_id, appointment_id, org_role_id,
      decision_type_id, department_id, max_amount, currency, field_limits_json, allow_without_review,
      status, expires_at, revoked_at, revoked_by, created_at, updated_at, version
    ) VALUES (${marks(20)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      agent_id = excluded.agent_id, oauth_grant_id = excluded.oauth_grant_id,
      appointment_id = excluded.appointment_id, org_role_id = excluded.org_role_id,
      decision_type_id = excluded.decision_type_id, department_id = excluded.department_id,
      max_amount = excluded.max_amount, currency = excluded.currency,
      field_limits_json = excluded.field_limits_json, allow_without_review = excluded.allow_without_review,
      status = excluded.status, expires_at = excluded.expires_at,
      revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by,
      updated_at = excluded.updated_at, version = excluded.version`);
  const getDelegation = sql("SELECT * FROM authorization_agent_decision_delegations WHERE workspace_id = ? AND id = ?");
  const revokeDelegation = sql(`UPDATE authorization_agent_decision_delegations
    SET status = 'revoked', revoked_by = ?, revoked_at = ?, updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND id = ? AND status = 'active'`);

  return sqliteRepositoryOf<DecisionRightsRepository>(database, {
    listRules: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.decisionTypeId) {
        where.push("(LOWER(decision_type_id) = LOWER(?) OR decision_type_id = '*')");
        params.push(filter.decisionTypeId.trim());
      }
      if (filter.departmentId !== undefined) {
        where.push("department_id = ?");
        params.push(filter.departmentId);
      }
      const rows = database
        .prepare(`SELECT * FROM authorization_decision_rights_rules WHERE ${where.join(" AND ")} ORDER BY priority ASC, id ASC`)
        .all(...params) as RuleRow[];
      return rows.map(ruleFromRow);
    },
    getRule: (workspaceId, id) => {
      const row = getRule.get(workspaceId, id) as RuleRow | undefined;
      return row ? ruleFromRow(row) : undefined;
    },
    putRule: (rule) => {
      putRule.run(...ruleValues(rule));
    },
    deleteRule: (workspaceId, id) => deleteRule.run(workspaceId, id).changes > 0,

    consumeWithoutReviewDailyCap: (input) => {
      // Runs inside SQLite's serialized turn; wrap in an explicit immediate write if not already transacting.
      ensureCapRow.run(input.workspaceId, input.scopeKey, input.dayKey, input.usage.createdAt);
      const updated = incrementCap.run(
        input.usage.createdAt,
        input.workspaceId,
        input.scopeKey,
        input.dayKey,
        input.dailyCap,
      );
      const row = readCap.get(input.workspaceId, input.scopeKey, input.dayKey) as { used_count: number } | undefined;
      const usedToday = Number(row?.used_count ?? 0);
      if (updated.changes === 0) {
        return { allowed: false, usedToday, dailyCap: input.dailyCap, dayKey: input.dayKey, scopeKey: input.scopeKey };
      }
      insertUsage.run(...usageValues(input.usage));
      return {
        allowed: true,
        usedToday,
        dailyCap: input.dailyCap,
        dayKey: input.dayKey,
        scopeKey: input.scopeKey,
        usageId: input.usage.id,
      };
    },
    releaseWithoutReviewDailyCap: (input) => {
      decrementCap.run(input.releasedAt, input.workspaceId, input.scopeKey, input.dayKey);
      if (input.usageId) {
        deleteUsage.run(input.workspaceId, input.usageId);
      }
    },
    getDailyCapUsed: (workspaceId, scopeKey, dayKey) => {
      const row = readCap.get(workspaceId, scopeKey, dayKey) as { used_count: number } | undefined;
      return Number(row?.used_count ?? 0);
    },
    recordUsage: (usage) => {
      insertUsage.run(...usageValues(usage));
    },
    listUsage: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.decisionTypeId) { where.push("decision_type_id = ?"); params.push(filter.decisionTypeId); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.dayKey) { where.push("day_key = ?"); params.push(filter.dayKey); }
      params.push(filter.limit ?? 200);
      const rows = database
        .prepare(`SELECT * FROM authorization_agent_decision_usage WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`)
        .all(...params) as UsageRow[];
      return rows.map(usageFromRow);
    },

    putDelegation: (delegation) => {
      putDelegation.run(...delegationValues(delegation));
    },
    getDelegation: (workspaceId, id) => {
      const row = getDelegation.get(workspaceId, id) as DelegationRow | undefined;
      return row ? delegationFromRow(row) : undefined;
    },
    listDelegations: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.delegatingUserId) { where.push("delegating_user_id = ?"); params.push(filter.delegatingUserId); }
      if (filter.agentId) { where.push("(agent_id = ? OR agent_id = '*')"); params.push(filter.agentId); }
      if (filter.decisionTypeId) {
        where.push("(LOWER(decision_type_id) = LOWER(?) OR decision_type_id = '*')");
        params.push(filter.decisionTypeId.trim());
      }
      if (filter.status) { where.push("status = ?"); params.push(filter.status); }
      const rows = database
        .prepare(`SELECT * FROM authorization_agent_decision_delegations WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC`)
        .all(...params) as DelegationRow[];
      return rows.map(delegationFromRow);
    },
    revokeDelegation: (workspaceId, id, revokedBy, revokedAt) =>
      revokeDelegation.run(revokedBy, revokedAt, revokedAt, workspaceId, id).changes > 0,
  });
}

export function postgresDecisionRights(database: PostgresDatabase): DecisionRightsRepository {
  return pgRepositoryOf<DecisionRightsRepository>(database, {
    listRules: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.decisionTypeId) {
        params.push(filter.decisionTypeId.trim());
        where.push(`(LOWER(decision_type_id) = LOWER($${params.length}) OR decision_type_id = '*')`);
      }
      if (filter.departmentId !== undefined) {
        params.push(filter.departmentId);
        where.push(`department_id = $${params.length}`);
      }
      const res = await on.query<RuleRow>(
        `SELECT * FROM authorization_decision_rights_rules WHERE ${where.join(" AND ")} ORDER BY priority ASC, id COLLATE "C" ASC`,
        params,
      );
      return res.rows.map(ruleFromRow);
    },
    getRule: async (on, workspaceId, id) => {
      const row = (await on.query<RuleRow>(
        "SELECT * FROM authorization_decision_rights_rules WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? ruleFromRow(row) : undefined;
    },
    putRule: async (on, rule) => {
      await on.query(`INSERT INTO authorization_decision_rights_rules (
          id, workspace_id, decision_type_id, name, description, priority, department_id,
          include_descendants, condition_json, deciders_json, consulted_json, informed_json,
          driver_json, agent_decision, agent_without_review_limits_json, created_by, updated_by,
          created_at, updated_at, version
        ) VALUES (${ph(20)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          decision_type_id = excluded.decision_type_id, name = excluded.name, description = excluded.description,
          priority = excluded.priority, department_id = excluded.department_id,
          include_descendants = excluded.include_descendants, condition_json = excluded.condition_json,
          deciders_json = excluded.deciders_json, consulted_json = excluded.consulted_json,
          informed_json = excluded.informed_json, driver_json = excluded.driver_json,
          agent_decision = excluded.agent_decision,
          agent_without_review_limits_json = excluded.agent_without_review_limits_json,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at, version = excluded.version`, ruleValues(rule));
    },
    deleteRule: async (on, workspaceId, id) => {
      const res = await on.query(
        "DELETE FROM authorization_decision_rights_rules WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },

    consumeWithoutReviewDailyCap: async (on, input) => {
      // Atomic row-locked counter update: concurrent READ COMMITTED transactions serialize on the PK row lock
      // and re-evaluate `used_count < $5` against the committed value, making over-cap races impossible.
      await on.query(
        `INSERT INTO authorization_agent_decision_caps (workspace_id, scope_key, day_key, used_count, updated_at)
         VALUES ($1, $2, $3, 0, $4)
         ON CONFLICT (workspace_id, scope_key, day_key) DO NOTHING`,
        [input.workspaceId, input.scopeKey, input.dayKey, input.usage.createdAt],
      );
      const updated = await on.query<{ used_count: number }>(
        `UPDATE authorization_agent_decision_caps
         SET used_count = used_count + 1, updated_at = $4
         WHERE workspace_id = $1 AND scope_key = $2 AND day_key = $3 AND used_count < $5
         RETURNING used_count`,
        [input.workspaceId, input.scopeKey, input.dayKey, input.usage.createdAt, input.dailyCap],
      );
      if (!updated.rows.length) {
        const current = await on.query<{ used_count: number }>(
          "SELECT used_count FROM authorization_agent_decision_caps WHERE workspace_id = $1 AND scope_key = $2 AND day_key = $3",
          [input.workspaceId, input.scopeKey, input.dayKey],
        );
        return {
          allowed: false,
          usedToday: Number(current.rows[0]?.used_count ?? input.dailyCap),
          dailyCap: input.dailyCap,
          dayKey: input.dayKey,
          scopeKey: input.scopeKey,
        };
      }
      const usedToday = Number(updated.rows[0].used_count);
      await on.query(
        `INSERT INTO authorization_agent_decision_usage (
          id, workspace_id, decision_id, decision_type_id, rule_id, scope_key, day_key,
          mode, agent_id, delegating_user_id, delegation_id, amount, currency, metadata_json, created_at
        ) VALUES (${ph(15)})`,
        usageValues(input.usage),
      );
      return {
        allowed: true,
        usedToday,
        dailyCap: input.dailyCap,
        dayKey: input.dayKey,
        scopeKey: input.scopeKey,
        usageId: input.usage.id,
      };
    },
    releaseWithoutReviewDailyCap: async (on, input) => {
      await on.query(
        `UPDATE authorization_agent_decision_caps
         SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END, updated_at = $4
         WHERE workspace_id = $1 AND scope_key = $2 AND day_key = $3`,
        [input.workspaceId, input.scopeKey, input.dayKey, input.releasedAt],
      );
      if (input.usageId) {
        await on.query(
          "DELETE FROM authorization_agent_decision_usage WHERE workspace_id = $1 AND id = $2",
          [input.workspaceId, input.usageId],
        );
      }
    },
    getDailyCapUsed: async (on, workspaceId, scopeKey, dayKey) => {
      const res = await on.query<{ used_count: number }>(
        "SELECT used_count FROM authorization_agent_decision_caps WHERE workspace_id = $1 AND scope_key = $2 AND day_key = $3",
        [workspaceId, scopeKey, dayKey],
      );
      return Number(res.rows[0]?.used_count ?? 0);
    },
    recordUsage: async (on, usage) => {
      await on.query(
        `INSERT INTO authorization_agent_decision_usage (
          id, workspace_id, decision_id, decision_type_id, rule_id, scope_key, day_key,
          mode, agent_id, delegating_user_id, delegation_id, amount, currency, metadata_json, created_at
        ) VALUES (${ph(15)})`,
        usageValues(usage),
      );
    },
    listUsage: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.decisionTypeId) { params.push(filter.decisionTypeId); where.push(`decision_type_id = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.dayKey) { params.push(filter.dayKey); where.push(`day_key = $${params.length}`); }
      params.push(filter.limit ?? 200);
      const res = await on.query<UsageRow>(
        `SELECT * FROM authorization_agent_decision_usage WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      );
      return res.rows.map(usageFromRow);
    },

    putDelegation: async (on, delegation) => {
      await on.query(`INSERT INTO authorization_agent_decision_delegations (
          id, workspace_id, delegating_user_id, agent_id, oauth_grant_id, appointment_id, org_role_id,
          decision_type_id, department_id, max_amount, currency, field_limits_json, allow_without_review,
          status, expires_at, revoked_at, revoked_by, created_at, updated_at, version
        ) VALUES (${ph(20)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          agent_id = excluded.agent_id, oauth_grant_id = excluded.oauth_grant_id,
          appointment_id = excluded.appointment_id, org_role_id = excluded.org_role_id,
          decision_type_id = excluded.decision_type_id, department_id = excluded.department_id,
          max_amount = excluded.max_amount, currency = excluded.currency,
          field_limits_json = excluded.field_limits_json, allow_without_review = excluded.allow_without_review,
          status = excluded.status, expires_at = excluded.expires_at,
          revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by,
          updated_at = excluded.updated_at, version = excluded.version`, delegationValues(delegation));
    },
    getDelegation: async (on, workspaceId, id) => {
      const row = (await on.query<DelegationRow>(
        "SELECT * FROM authorization_agent_decision_delegations WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? delegationFromRow(row) : undefined;
    },
    listDelegations: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.delegatingUserId) { params.push(filter.delegatingUserId); where.push(`delegating_user_id = $${params.length}`); }
      if (filter.agentId) { params.push(filter.agentId); where.push(`(agent_id = $${params.length} OR agent_id = '*')`); }
      if (filter.decisionTypeId) {
        params.push(filter.decisionTypeId.trim());
        where.push(`(LOWER(decision_type_id) = LOWER($${params.length}) OR decision_type_id = '*')`);
      }
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      const res = await on.query<DelegationRow>(
        `SELECT * FROM authorization_agent_decision_delegations WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC`,
        params,
      );
      return res.rows.map(delegationFromRow);
    },
    revokeDelegation: async (on, workspaceId, id, revokedBy, revokedAt) => {
      const res = await on.query(
        `UPDATE authorization_agent_decision_delegations
         SET status = 'revoked', revoked_by = $1, revoked_at = $2, updated_at = $2, version = version + 1
         WHERE workspace_id = $3 AND id = $4 AND status = 'active'`,
        [revokedBy, revokedAt, workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },
  }, { lock: "decision_rights" });
}
