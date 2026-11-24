import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import { administeredColumns, grantRow, settingRow, subjectColumns, type GrantDbRow, type SettingDbRow } from "../schema/access.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteAccess(database: SqliteDatabase): AccessRepository {
  const sql = (text: string) => database.prepare(text);
  const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");
  const putGrant = sql(`INSERT INTO grants (workspace_id, resource_type, resource_id, subject_kind, subject_id, role, granted_by, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, resource_type, resource_id, subject_kind, subject_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at`);
  const removeGrant = sql("DELETE FROM grants WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? AND subject_kind = ? AND subject_id = ?");
  const getSetting = sql("SELECT version FROM resource_settings WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? AND key = ?");
  const putSetting = sql(`INSERT INTO resource_settings (workspace_id, resource_type, resource_id, key, value, changed_by, changed_at, version, by_administrator, lock_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT (workspace_id, resource_type, resource_id, key) DO UPDATE SET value = excluded.value, changed_by = excluded.changed_by, changed_at = excluded.changed_at,
      version = resource_settings.version + 1, by_administrator = excluded.by_administrator, lock_json = excluded.lock_json`);
  const store = repositoryOf<AccessRepository>(database, {
    grants: (workspace, type, resources) => resources.length ? (sql(`SELECT * FROM grants WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(resources.length)})
      ORDER BY granted_at, subject_kind, subject_id`).all(workspace, type, ...resources) as GrantDbRow[]).map(grantRow) : [],
    granted: (workspace, type, subjects) => {
      if (!subjects.length) return [];
      const clauses = subjects.map(() => "(subject_kind = ? AND subject_id = ?)").join(" OR ");
      return (sql(`SELECT DISTINCT resource_id FROM grants WHERE workspace_id = ? AND resource_type = ? AND (${clauses}) ORDER BY resource_id`)
        .all(workspace, type, ...subjects.flatMap(subjectColumns)) as { resource_id: string }[]).map((row) => row.resource_id);
    },
    grantsOf: (workspace, subject) => (sql("SELECT * FROM grants WHERE workspace_id = ? AND subject_kind = ? AND subject_id = ? ORDER BY resource_type, resource_id")
      .all(workspace, ...subjectColumns(subject)) as GrantDbRow[]).map(grantRow),
    putGrant: (workspace, grant) => void putGrant.run(workspace, grant.type, grant.resource, ...subjectColumns(grant.subject), grant.role, grant.grantedBy, grant.grantedAt),
    removeGrant: (workspace, type, resource, subject) => void removeGrant.run(workspace, type, resource, ...subjectColumns(subject)),
    settings: (workspace, type, resources) => resources.length ? (sql(`SELECT * FROM resource_settings WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(resources.length)})
      ORDER BY resource_id, key`).all(workspace, type, ...resources) as SettingDbRow[]).map(settingRow) : [],
    putSetting: (workspace, setting, expectedVersion) => {
      const there = getSetting.get(workspace, setting.type, setting.resource, setting.key) as { version: number } | undefined;
      if ((there?.version ?? 0) !== expectedVersion) return false;
      putSetting.run(workspace, setting.type, setting.resource, setting.key, setting.value, setting.changedBy, setting.changedAt, ...administeredColumns(setting));
      return true;
    },
    forget: (workspace, type, resources) => {
      if (!resources.length) return;
      for (const table of ["grants", "resource_settings"]) {
        sql(`DELETE FROM ${table} WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(resources.length)})`).run(workspace, type, ...resources);
      }
    },
  }, { readJoins: ["grants", "settings"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
