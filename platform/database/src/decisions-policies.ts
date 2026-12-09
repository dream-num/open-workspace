import type { DecisionScope } from "@open-workspace/core/decisions";
import type {
  DecisionsPoliciesRepository,
  PolicyStatus,
  StoredDecisionPolicyPin,
  StoredPolicyUserView,
  StoredWorkspacePolicy,
} from "@open-workspace/decisions-server/policy-repository";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP84-Lite: Policies in Force Lite (DEC-BP-080 to 083, DEC-BP-AT-26 to 29; reserved migrations 820–821).
 *
 * Strictly additive paired SQLite & PostgreSQL migrations and repository implementations:
 *   - 820: `workspace_policies`
 *   - 821: `decision_policy_pins` and `policy_user_views`
 * Every table carries transitive ON DELETE CASCADE from `workspaces (id)`.
 */

const migration820 = (big: string) => `
  CREATE TABLE workspace_policies (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'general',
    drive_file_id TEXT,
    pinned_file_version TEXT,
    version_number INTEGER NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    rules_text TEXT NOT NULL DEFAULT '',
    policy_limits_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'draft'
      CHECK (status IN ('draft', 'approved_locked', 'superseded', 'retired')),
    effective_from ${big},
    effective_until ${big},
    supersedes_policy_id TEXT,
    owner_user_id TEXT NOT NULL,
    department_ids_json TEXT NOT NULL DEFAULT '[]',
    decision_type_ids_json TEXT NOT NULL DEFAULT '[]',
    approved_by TEXT,
    approved_at ${big},
    approval_request_id TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, slug, version_number)
  );
  CREATE INDEX workspace_policies_slug_effective
    ON workspace_policies (workspace_id, slug, effective_from);
  CREATE INDEX workspace_policies_drive_file
    ON workspace_policies (workspace_id, drive_file_id);
  CREATE INDEX workspace_policies_status
    ON workspace_policies (workspace_id, status);
`;

const migration821 = (big: string) => `
  CREATE TABLE decision_policy_pins (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    policy_version_number INTEGER NOT NULL,
    policy_title TEXT NOT NULL,
    policy_effective_from ${big} NOT NULL,
    pinned_file_version TEXT,
    is_exception INTEGER NOT NULL DEFAULT 0,
    exception_reason TEXT,
    exception_scope TEXT
      CHECK (exception_scope IS NULL OR exception_scope IN ('this_case_only', 'until_date', 'standing')),
    approved_by_user_id TEXT,
    pinned_by TEXT NOT NULL,
    pinned_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, policy_id) REFERENCES workspace_policies (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_policy_pins_decision
    ON decision_policy_pins (workspace_id, decision_id, pinned_at DESC);
  CREATE INDEX decision_policy_pins_policy
    ON decision_policy_pins (workspace_id, policy_id, pinned_at DESC);

  CREATE TABLE policy_user_views (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    policy_slug TEXT NOT NULL,
    user_id TEXT NOT NULL,
    last_seen_version INTEGER NOT NULL,
    last_seen_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, policy_slug, user_id)
  );
  CREATE INDEX policy_user_views_user
    ON policy_user_views (workspace_id, user_id, last_seen_at DESC);
`;

export const decisionsPoliciesMigrations: Migration[] = [
  {
    id: 820,
    name: "decisions_workspace_policies",
    sqlite: migration820("INTEGER"),
    postgres: migration820("BIGINT"),
  },
  {
    id: 821,
    name: "decisions_policy_pins_and_user_views",
    sqlite: migration821("INTEGER"),
    postgres: migration821("BIGINT"),
  },
];

export const decisionsPoliciesTables = [
  "workspace_policies",
  "decision_policy_pins",
  "policy_user_views",
] as const;

interface PolicyRow {
  id: string;
  workspace_id: string;
  slug: string;
  title: string;
  category: string;
  drive_file_id: string | null;
  pinned_file_version: string | null;
  version_number: number;
  summary: string;
  rules_text: string;
  policy_limits_json: string;
  status: string;
  effective_from: number | string | null;
  effective_until: number | string | null;
  supersedes_policy_id: string | null;
  owner_user_id: string;
  department_ids_json: string;
  decision_type_ids_json: string;
  approved_by: string | null;
  approved_at: number | string | null;
  approval_request_id: string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface PolicyPinRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  policy_id: string;
  policy_version_number: number;
  policy_title: string;
  policy_effective_from: number | string;
  pinned_file_version: string | null;
  is_exception: number;
  exception_reason: string | null;
  exception_scope: string | null;
  approved_by_user_id: string | null;
  pinned_by: string;
  pinned_at: number | string;
}

interface PolicyUserViewRow {
  workspace_id: string;
  policy_slug: string;
  user_id: string;
  last_seen_version: number;
  last_seen_at: number | string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function policyFromRow(row: PolicyRow): StoredWorkspacePolicy {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    title: row.title,
    category: row.category,
    driveFileId: row.drive_file_id,
    pinnedFileVersion: row.pinned_file_version,
    versionNumber: Number(row.version_number),
    summary: row.summary,
    rulesText: row.rules_text,
    policyLimits: parseJson<Record<string, unknown>>(row.policy_limits_json, {}),
    status: row.status as PolicyStatus,
    effectiveFrom: row.effective_from !== null ? Number(row.effective_from) : null,
    effectiveUntil: row.effective_until !== null ? Number(row.effective_until) : null,
    supersedesPolicyId: row.supersedes_policy_id,
    ownerUserId: row.owner_user_id,
    departmentIds: parseJson<string[]>(row.department_ids_json, []),
    decisionTypeIds: parseJson<string[]>(row.decision_type_ids_json, []),
    approvedBy: row.approved_by,
    approvedAt: row.approved_at !== null ? Number(row.approved_at) : null,
    approvalRequestId: row.approval_request_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function policyValues(p: StoredWorkspacePolicy): unknown[] {
  return [
    p.id,
    p.workspaceId,
    p.slug,
    p.title,
    p.category,
    p.driveFileId,
    p.pinnedFileVersion,
    p.versionNumber,
    p.summary,
    p.rulesText,
    JSON.stringify(p.policyLimits),
    p.status,
    p.effectiveFrom,
    p.effectiveUntil,
    p.supersedesPolicyId,
    p.ownerUserId,
    JSON.stringify(p.departmentIds),
    JSON.stringify(p.decisionTypeIds),
    p.approvedBy,
    p.approvedAt,
    p.approvalRequestId,
    p.createdAt,
    p.updatedAt,
  ];
}

function pinFromRow(row: PolicyPinRow): StoredDecisionPolicyPin {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    policyId: row.policy_id,
    policyVersionNumber: Number(row.policy_version_number),
    policyTitle: row.policy_title,
    policyEffectiveFrom: Number(row.policy_effective_from),
    pinnedFileVersion: row.pinned_file_version,
    isException: Number(row.is_exception) === 1,
    exceptionReason: row.exception_reason,
    exceptionScope: (row.exception_scope as DecisionScope | null) ?? null,
    approvedByUserId: row.approved_by_user_id,
    pinnedBy: row.pinned_by,
    pinnedAt: Number(row.pinned_at),
  };
}

function pinValues(p: StoredDecisionPolicyPin): unknown[] {
  return [
    p.id,
    p.workspaceId,
    p.decisionId,
    p.policyId,
    p.policyVersionNumber,
    p.policyTitle,
    p.policyEffectiveFrom,
    p.pinnedFileVersion,
    p.isException ? 1 : 0,
    p.exceptionReason,
    p.exceptionScope,
    p.approvedByUserId,
    p.pinnedBy,
    p.pinnedAt,
  ];
}

function viewFromRow(row: PolicyUserViewRow): StoredPolicyUserView {
  return {
    workspaceId: row.workspace_id,
    policySlug: row.policy_slug,
    userId: row.user_id,
    lastSeenVersion: Number(row.last_seen_version),
    lastSeenAt: Number(row.last_seen_at),
  };
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function sqliteDecisionsPolicies(database: SqliteDatabase): DecisionsPoliciesRepository {
  const sql = (text: string) => database.prepare(text);

  const putPolicy = sql(`INSERT INTO workspace_policies (
      id, workspace_id, slug, title, category, drive_file_id, pinned_file_version,
      version_number, summary, rules_text, policy_limits_json, status,
      effective_from, effective_until, supersedes_policy_id, owner_user_id,
      department_ids_json, decision_type_ids_json, approved_by, approved_at,
      approval_request_id, created_at, updated_at
    ) VALUES (${marks(23)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title,
      category = excluded.category,
      drive_file_id = excluded.drive_file_id,
      pinned_file_version = excluded.pinned_file_version,
      summary = excluded.summary,
      rules_text = excluded.rules_text,
      policy_limits_json = excluded.policy_limits_json,
      status = excluded.status,
      effective_from = excluded.effective_from,
      effective_until = excluded.effective_until,
      supersedes_policy_id = excluded.supersedes_policy_id,
      department_ids_json = excluded.department_ids_json,
      decision_type_ids_json = excluded.decision_type_ids_json,
      approved_by = excluded.approved_by,
      approved_at = excluded.approved_at,
      approval_request_id = excluded.approval_request_id,
      updated_at = excluded.updated_at`);

  const getPolicy = sql("SELECT * FROM workspace_policies WHERE workspace_id = ? AND id = ?");
  const lockDraftStmt = sql(`UPDATE workspace_policies
      SET status = ?,
          effective_from = ?,
          effective_until = ?,
          supersedes_policy_id = ?,
          pinned_file_version = ?,
          approval_request_id = ?,
          approved_by = ?,
          approved_at = ?,
          updated_at = ?
      WHERE workspace_id = ? AND id = ? AND status = 'draft'`);
  const listBySlugStmt = sql(
    "SELECT * FROM workspace_policies WHERE workspace_id = ? AND slug = ? ORDER BY version_number DESC, created_at DESC",
  );
  const maxVersion = sql(
    "SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM workspace_policies WHERE workspace_id = ? AND slug = ?",
  );

  const putPin = sql(`INSERT INTO decision_policy_pins (
      id, workspace_id, decision_id, policy_id, policy_version_number, policy_title,
      policy_effective_from, pinned_file_version, is_exception, exception_reason,
      exception_scope, approved_by_user_id, pinned_by, pinned_at
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      is_exception = excluded.is_exception,
      exception_reason = excluded.exception_reason,
      exception_scope = excluded.exception_scope,
      approved_by_user_id = excluded.approved_by_user_id,
      pinned_at = excluded.pinned_at`);

  const getPin = sql("SELECT * FROM decision_policy_pins WHERE workspace_id = ? AND id = ?");
  const listPinsByDecision = sql(
    "SELECT * FROM decision_policy_pins WHERE workspace_id = ? AND decision_id = ? ORDER BY pinned_at DESC, id ASC",
  );
  const listPinsByPolicy = sql(
    "SELECT * FROM decision_policy_pins WHERE workspace_id = ? AND policy_id = ? ORDER BY pinned_at DESC, id ASC LIMIT ?",
  );

  const upsertView = sql(`INSERT INTO policy_user_views (
      workspace_id, policy_slug, user_id, last_seen_version, last_seen_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, policy_slug, user_id) DO UPDATE SET
      last_seen_version = CASE
        WHEN excluded.last_seen_version > policy_user_views.last_seen_version
        THEN excluded.last_seen_version
        ELSE policy_user_views.last_seen_version
      END,
      last_seen_at = excluded.last_seen_at`);
  const getView = sql(
    "SELECT * FROM policy_user_views WHERE workspace_id = ? AND policy_slug = ? AND user_id = ?",
  );
  const listViews = sql(
    "SELECT * FROM policy_user_views WHERE workspace_id = ? AND user_id = ? ORDER BY last_seen_at DESC",
  );

  return sqliteRepositoryOf<DecisionsPoliciesRepository>(database, {
    putPolicy: (policy) => {
      putPolicy.run(...policyValues(policy));
    },
    lockDraftPolicy: (policy) => {
      const info = lockDraftStmt.run(
        policy.status,
        policy.effectiveFrom,
        policy.effectiveUntil,
        policy.supersedesPolicyId,
        policy.pinnedFileVersion,
        policy.approvalRequestId,
        policy.approvedBy,
        policy.approvedAt,
        policy.updatedAt,
        policy.workspaceId,
        policy.id,
      );
      return Number(info.changes) > 0;
    },
    getPolicy: (workspaceId, id) => {
      const row = getPolicy.get(workspaceId, id) as PolicyRow | undefined;
      return row ? policyFromRow(row) : undefined;
    },
    listPolicies: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.slug) {
        where.push("slug = ?");
        params.push(filter.slug);
      }
      if (filter.driveFileId) {
        where.push("drive_file_id = ?");
        params.push(filter.driveFileId);
      }
      if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        if (statuses.length > 0) {
          where.push(`status IN (${marks(statuses.length)})`);
          params.push(...statuses);
        }
      }
      if (filter.asOfMs !== undefined) {
        where.push("effective_from IS NOT NULL", "effective_from <= ?", "(effective_until IS NULL OR effective_until > ?)");
        params.push(filter.asOfMs, filter.asOfMs);
      }
      if (filter.afterId !== undefined) {
        where.push("id > ?");
        params.push(filter.afterId);
      }
      const orderBy = filter.afterId !== undefined
        ? "id ASC"
        : "slug ASC, version_number DESC, created_at DESC";
      let query = `SELECT * FROM workspace_policies WHERE ${where.join(" AND ")} ORDER BY ${orderBy}`;
      if (filter.limit !== undefined) {
        query += " LIMIT ?";
        params.push(Math.max(1, filter.limit));
      }
      return (sql(query).all(...params) as PolicyRow[]).map(policyFromRow);
    },
    listPoliciesForSlugForUpdate: (workspaceId, slug) => {
      return (listBySlugStmt.all(workspaceId, slug) as PolicyRow[]).map(policyFromRow);
    },
    nextVersionNumber: (workspaceId, slug) => {
      const row = maxVersion.get(workspaceId, slug) as { max_ver: number } | undefined;
      return Number(row?.max_ver ?? 0) + 1;
    },

    putDecisionPin: (pin) => {
      putPin.run(...pinValues(pin));
    },
    getDecisionPin: (workspaceId, id) => {
      const row = getPin.get(workspaceId, id) as PolicyPinRow | undefined;
      return row ? pinFromRow(row) : undefined;
    },
    listDecisionPins: (workspaceId, decisionId) => {
      return (listPinsByDecision.all(workspaceId, decisionId) as PolicyPinRow[]).map(pinFromRow);
    },
    listPinsByPolicy: (workspaceId, policyId, limit = 100) => {
      const clamped = Math.min(Math.max(limit, 1), 500);
      return (listPinsByPolicy.all(workspaceId, policyId, clamped) as PolicyPinRow[]).map(pinFromRow);
    },

    upsertUserView: (view) => {
      upsertView.run(view.workspaceId, view.policySlug, view.userId, view.lastSeenVersion, view.lastSeenAt);
    },
    getUserView: (workspaceId, policySlug, userId) => {
      const row = getView.get(workspaceId, policySlug, userId) as PolicyUserViewRow | undefined;
      return row ? viewFromRow(row) : undefined;
    },
    listUserViews: (workspaceId, userId) => {
      return (listViews.all(workspaceId, userId) as PolicyUserViewRow[]).map(viewFromRow);
    },
  });
}

export function postgresDecisionsPolicies(database: PostgresDatabase): DecisionsPoliciesRepository {
  return pgRepositoryOf<DecisionsPoliciesRepository>(database, {
    putPolicy: async (on, policy) => {
      await on.query(
        `INSERT INTO workspace_policies (
          id, workspace_id, slug, title, category, drive_file_id, pinned_file_version,
          version_number, summary, rules_text, policy_limits_json, status,
          effective_from, effective_until, supersedes_policy_id, owner_user_id,
          department_ids_json, decision_type_ids_json, approved_by, approved_at,
          approval_request_id, created_at, updated_at
        ) VALUES (${ph(23)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          title = EXCLUDED.title,
          category = EXCLUDED.category,
          drive_file_id = EXCLUDED.drive_file_id,
          pinned_file_version = EXCLUDED.pinned_file_version,
          summary = EXCLUDED.summary,
          rules_text = EXCLUDED.rules_text,
          policy_limits_json = EXCLUDED.policy_limits_json,
          status = EXCLUDED.status,
          effective_from = EXCLUDED.effective_from,
          effective_until = EXCLUDED.effective_until,
          supersedes_policy_id = EXCLUDED.supersedes_policy_id,
          department_ids_json = EXCLUDED.department_ids_json,
          decision_type_ids_json = EXCLUDED.decision_type_ids_json,
          approved_by = EXCLUDED.approved_by,
          approved_at = EXCLUDED.approved_at,
          approval_request_id = EXCLUDED.approval_request_id,
          updated_at = EXCLUDED.updated_at`,
        policyValues(policy),
      );
    },
    lockDraftPolicy: async (on, policy) => {
      const res = await on.query(
        `UPDATE workspace_policies
          SET status = $1,
              effective_from = $2,
              effective_until = $3,
              supersedes_policy_id = $4,
              pinned_file_version = $5,
              approval_request_id = $6,
              approved_by = $7,
              approved_at = $8,
              updated_at = $9
          WHERE workspace_id = $10 AND id = $11 AND status = 'draft'`,
        [
          policy.status,
          policy.effectiveFrom,
          policy.effectiveUntil,
          policy.supersedesPolicyId,
          policy.pinnedFileVersion,
          policy.approvalRequestId,
          policy.approvedBy,
          policy.approvedAt,
          policy.updatedAt,
          policy.workspaceId,
          policy.id,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },
    getPolicy: async (on, workspaceId, id) => {
      const { rows } = await on.query<PolicyRow>(
        "SELECT * FROM workspace_policies WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      );
      return rows[0] ? policyFromRow(rows[0]) : undefined;
    },
    listPolicies: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      const next = (val: unknown) => {
        params.push(val);
        return `$${params.length}`;
      };
      if (filter.slug) {
        where.push(`slug = ${next(filter.slug)}`);
      }
      if (filter.driveFileId) {
        where.push(`drive_file_id = ${next(filter.driveFileId)}`);
      }
      if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        if (statuses.length > 0) {
          const placeholders = statuses.map((s) => next(s));
          where.push(`status IN (${placeholders.join(", ")})`);
        }
      }
      if (filter.asOfMs !== undefined) {
        const p1 = next(filter.asOfMs);
        const p2 = next(filter.asOfMs);
        where.push("effective_from IS NOT NULL", `effective_from <= ${p1}`, `(effective_until IS NULL OR effective_until > ${p2})`);
      }
      if (filter.afterId !== undefined) {
        where.push(`id COLLATE "C" > ${next(filter.afterId)}`);
      }
      const orderBy = filter.afterId !== undefined
        ? 'id COLLATE "C" ASC'
        : 'slug COLLATE "C" ASC, version_number DESC, created_at DESC';
      let query = `SELECT * FROM workspace_policies WHERE ${where.join(" AND ")} ORDER BY ${orderBy}`;
      if (filter.limit !== undefined) {
        query += ` LIMIT ${next(Math.max(1, filter.limit))}`;
      }
      const { rows } = await on.query<PolicyRow>(query, params);
      return rows.map(policyFromRow);
    },
    listPoliciesForSlugForUpdate: async (on, workspaceId, slug) => {
      const { rows } = await on.query<PolicyRow>(
        `SELECT * FROM workspace_policies
          WHERE workspace_id = $1 AND slug = $2
          ORDER BY version_number DESC, created_at DESC
          FOR UPDATE`,
        [workspaceId, slug],
      );
      return rows.map(policyFromRow);
    },
    nextVersionNumber: async (on, workspaceId, slug) => {
      const { rows } = await on.query<{ max_ver: number | string }>(
        "SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM workspace_policies WHERE workspace_id = $1 AND slug = $2",
        [workspaceId, slug],
      );
      return Number(rows[0]?.max_ver ?? 0) + 1;
    },

    putDecisionPin: async (on, pin) => {
      await on.query(
        `INSERT INTO decision_policy_pins (
          id, workspace_id, decision_id, policy_id, policy_version_number, policy_title,
          policy_effective_from, pinned_file_version, is_exception, exception_reason,
          exception_scope, approved_by_user_id, pinned_by, pinned_at
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          is_exception = EXCLUDED.is_exception,
          exception_reason = EXCLUDED.exception_reason,
          exception_scope = EXCLUDED.exception_scope,
          approved_by_user_id = EXCLUDED.approved_by_user_id,
          pinned_at = EXCLUDED.pinned_at`,
        pinValues(pin),
      );
    },
    getDecisionPin: async (on, workspaceId, id) => {
      const { rows } = await on.query<PolicyPinRow>(
        "SELECT * FROM decision_policy_pins WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      );
      return rows[0] ? pinFromRow(rows[0]) : undefined;
    },
    listDecisionPins: async (on, workspaceId, decisionId) => {
      const { rows } = await on.query<PolicyPinRow>(
        `SELECT * FROM decision_policy_pins
          WHERE workspace_id = $1 AND decision_id = $2
          ORDER BY pinned_at DESC, id COLLATE "C" ASC`,
        [workspaceId, decisionId],
      );
      return rows.map(pinFromRow);
    },
    listPinsByPolicy: async (on, workspaceId, policyId, limit = 100) => {
      const clamped = Math.min(Math.max(limit, 1), 500);
      const { rows } = await on.query<PolicyPinRow>(
        `SELECT * FROM decision_policy_pins
          WHERE workspace_id = $1 AND policy_id = $2
          ORDER BY pinned_at DESC, id COLLATE "C" ASC LIMIT $3`,
        [workspaceId, policyId, clamped],
      );
      return rows.map(pinFromRow);
    },

    upsertUserView: async (on, view) => {
      await on.query(
        `INSERT INTO policy_user_views (
          workspace_id, policy_slug, user_id, last_seen_version, last_seen_at
        ) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, policy_slug, user_id) DO UPDATE SET
          last_seen_version = GREATEST(policy_user_views.last_seen_version, EXCLUDED.last_seen_version),
          last_seen_at = EXCLUDED.last_seen_at`,
        [view.workspaceId, view.policySlug, view.userId, view.lastSeenVersion, view.lastSeenAt],
      );
    },
    getUserView: async (on, workspaceId, policySlug, userId) => {
      const { rows } = await on.query<PolicyUserViewRow>(
        "SELECT * FROM policy_user_views WHERE workspace_id = $1 AND policy_slug = $2 AND user_id = $3",
        [workspaceId, policySlug, userId],
      );
      return rows[0] ? viewFromRow(rows[0]) : undefined;
    },
    listUserViews: async (on, workspaceId, userId) => {
      const { rows } = await on.query<PolicyUserViewRow>(
        "SELECT * FROM policy_user_views WHERE workspace_id = $1 AND user_id = $2 ORDER BY last_seen_at DESC",
        [workspaceId, userId],
      );
      return rows.map(viewFromRow);
    },
  });
}
