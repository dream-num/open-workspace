import type { GoalInitiationMode } from "@open-workspace/core/projects";
import type {
  ProjectInitiationPolicyRepository,
  StoredProjectInitiationPolicy,
} from "@open-workspace/authorization-server/goal-policy-repository";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * ADR 0117: Project initiation policy table inside unified authorization (migration 853).
 * Strictly additive; paired SQLite and PostgreSQL DDL.
 */

const migration853 = (big: string) => `
  CREATE TABLE authorization_goal_initiation_policy (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    mode TEXT NOT NULL DEFAULT 'everyone' CHECK (mode IN ('everyone', 'scoped')),
    group_ids_json TEXT NOT NULL DEFAULT '[]',
    department_ids_json TEXT NOT NULL DEFAULT '[]',
    user_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
`;

export const projectInitiationPolicyMigrations: Migration[] = [
  {
    id: 853,
    name: "authorization: project initiation policy (everyone or scoped groups, departments, and users)",
    sqlite: migration853("INTEGER"),
    postgres: migration853("BIGINT"),
  },
];

export const projectInitiationPolicyTables = ["authorization_goal_initiation_policy"] as const;

interface PolicyRow {
  workspace_id: string;
  mode: string;
  group_ids_json: string;
  department_ids_json: string;
  user_ids_json: string;
  updated_by: string;
  updated_at: number | string;
  version: number | string;
}

function toStored(row: PolicyRow): StoredProjectInitiationPolicy {
  return {
    workspaceId: row.workspace_id,
    mode: (row.mode === "scoped" ? "scoped" : "everyone") as GoalInitiationMode,
    groupIdsJson: row.group_ids_json,
    departmentIdsJson: row.department_ids_json,
    userIdsJson: row.user_ids_json,
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
}

export function sqliteProjectInitiationPolicy(database: SqliteDatabase): ProjectInitiationPolicyRepository {
  const selectStmt = database.prepare(
    "SELECT * FROM authorization_goal_initiation_policy WHERE workspace_id = ?",
  );
  const upsertStmt = database.prepare(
    `INSERT INTO authorization_goal_initiation_policy
      (workspace_id, mode, group_ids_json, department_ids_json, user_ids_json, updated_by, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
      mode = excluded.mode,
      group_ids_json = excluded.group_ids_json,
      department_ids_json = excluded.department_ids_json,
      user_ids_json = excluded.user_ids_json,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at,
      version = excluded.version`,
  );

  return sqliteRepositoryOf<ProjectInitiationPolicyRepository>(database, {
    get: (workspaceId) => {
      const row = selectStmt.get(workspaceId) as PolicyRow | undefined;
      return row ? toStored(row) : undefined;
    },
    put: (record, expectedVersion) => {
      const existing = selectStmt.get(record.workspaceId) as PolicyRow | undefined;
      const currentVersion = existing ? Number(existing.version) : 0;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(`GOAL_POLICY_VERSION_CONFLICT:${currentVersion}`);
      }
      const nextVersion = currentVersion + 1;
      upsertStmt.run(
        record.workspaceId,
        record.mode,
        record.groupIdsJson,
        record.departmentIdsJson,
        record.userIdsJson,
        record.updatedBy,
        record.updatedAt,
        nextVersion,
      );
      return { ...record, version: nextVersion };
    },
  }, { joins: true });
}

export function postgresProjectInitiationPolicy(database: PostgresDatabase): ProjectInitiationPolicyRepository {
  return pgRepositoryOf<ProjectInitiationPolicyRepository>(database, {
    get: async (on, workspaceId) => {
      const res = await on.query<PolicyRow>(
        "SELECT * FROM authorization_goal_initiation_policy WHERE workspace_id = $1",
        [workspaceId],
      );
      const row = res.rows[0];
      return row ? toStored(row) : undefined;
    },
    put: async (on, record, expectedVersion) => {
      const existingRes = await on.query<PolicyRow>(
        "SELECT * FROM authorization_goal_initiation_policy WHERE workspace_id = $1 FOR UPDATE",
        [record.workspaceId],
      );
      const existing = existingRes.rows[0];
      const currentVersion = existing ? Number(existing.version) : 0;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(`GOAL_POLICY_VERSION_CONFLICT:${currentVersion}`);
      }
      const nextVersion = currentVersion + 1;
      await on.query(
        `INSERT INTO authorization_goal_initiation_policy
          (workspace_id, mode, group_ids_json, department_ids_json, user_ids_json, updated_by, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (workspace_id) DO UPDATE SET
          mode = EXCLUDED.mode,
          group_ids_json = EXCLUDED.group_ids_json,
          department_ids_json = EXCLUDED.department_ids_json,
          user_ids_json = EXCLUDED.user_ids_json,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at,
          version = EXCLUDED.version`,
        [
          record.workspaceId,
          record.mode,
          record.groupIdsJson,
          record.departmentIdsJson,
          record.userIdsJson,
          record.updatedBy,
          record.updatedAt,
          nextVersion,
        ],
      );
      return { ...record, version: nextVersion };
    },
  }, { joins: true });
}
