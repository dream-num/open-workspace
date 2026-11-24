import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import { administeredColumns, grantRow, settingRow, subjectColumns, type GrantDbRow, type SettingDbRow } from "../schema/access.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

export function postgresAccess(database: PostgresDatabase): AccessRepository {
  const store = repositoryOf<AccessRepository>(database, {
    grants: async (on, workspace, type, resources) => (await on.query<GrantDbRow>(
      "SELECT * FROM grants WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3) ORDER BY granted_at, subject_kind, subject_id", [workspace, type, resources])).rows.map(grantRow),
    async granted(on, workspace, type, subjects) {
      if (!subjects.length) return [];
      const values: unknown[] = [workspace, type];
      const clauses = subjects.map((subject) => { values.push(...subjectColumns(subject)); return `(subject_kind = $${values.length - 1} AND subject_id = $${values.length})`; });
      return (await on.query<{ resource_id: string }>(`SELECT DISTINCT resource_id FROM grants WHERE workspace_id = $1 AND resource_type = $2 AND (${clauses.join(" OR ")}) ORDER BY resource_id`, values))
        .rows.map((row) => row.resource_id);
    },
    grantsOf: async (on, workspace, subject) => (await on.query<GrantDbRow>(
      "SELECT * FROM grants WHERE workspace_id = $1 AND subject_kind = $2 AND subject_id = $3 ORDER BY resource_type, resource_id", [workspace, ...subjectColumns(subject)])).rows.map(grantRow),
    async putGrant(on, workspace, grant) {
      await on.query(`INSERT INTO grants (workspace_id, resource_type, resource_id, subject_kind, subject_id, role, granted_by, granted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, resource_type, resource_id, subject_kind, subject_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at`,
      [workspace, grant.type, grant.resource, ...subjectColumns(grant.subject), grant.role, grant.grantedBy, grant.grantedAt]);
    },
    async removeGrant(on, workspace, type, resource, subject) {
      await on.query("DELETE FROM grants WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3 AND subject_kind = $4 AND subject_id = $5", [workspace, type, resource, ...subjectColumns(subject)]);
    },
    settings: async (on, workspace, type, resources) => (await on.query<SettingDbRow>(
      "SELECT * FROM resource_settings WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3) ORDER BY resource_id, key", [workspace, type, resources])).rows.map(settingRow),
    async putSetting(on, workspace, setting, expectedVersion) {
      const values = [workspace, setting.type, setting.resource, setting.key, setting.value, setting.changedBy, setting.changedAt, ...administeredColumns(setting)];
      // Written only against the version it was read at, in one statement.
      const changed = expectedVersion === 0
        ? await on.query(`INSERT INTO resource_settings (workspace_id, resource_type, resource_id, key, value, changed_by, changed_at, version, by_administrator, lock_json)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9) ON CONFLICT DO NOTHING`, values)
        : await on.query(`UPDATE resource_settings SET value = $5, changed_by = $6, changed_at = $7, version = version + 1, by_administrator = $8, lock_json = $9
            WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3 AND key = $4 AND version = $10`, [...values, expectedVersion]);
      return (changed.rowCount ?? 0) > 0;
    },
    async forget(on, workspace, type, resources) {
      for (const table of ["grants", "resource_settings"]) await on.query(`DELETE FROM ${table} WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3)`, [workspace, type, resources]);
    },
  }, { readJoins: ["grants", "settings"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
