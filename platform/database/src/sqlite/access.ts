import type { Subject } from "@open-workspace/core/access";
import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import {
  administeredColumns, grantRow, partColumns, partRow, protectedPlaceRow, settingRow, subjectColumns, type GrantDbRow, type PartDbRow, type ProtectedPlaceDbRow, type SettingDbRow,
} from "../schema/access.ts";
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
  const putProtection = sql(`INSERT INTO protected_places (workspace_id, resource_type, resource_id, approvers, reverify_hours, export_verify, approval_days, protected_by, protected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, resource_type, resource_id) DO UPDATE SET approvers = excluded.approvers, reverify_hours = excluded.reverify_hours,
      export_verify = excluded.export_verify, approval_days = excluded.approval_days, protected_by = excluded.protected_by, protected_at = excluded.protected_at`);
  const allGrantsByType = sql("SELECT * FROM grants WHERE workspace_id = ? AND resource_type = ? ORDER BY granted_at, subject_kind, subject_id");
  const allSettingsByType = sql("SELECT * FROM resource_settings WHERE workspace_id = ? AND resource_type = ? ORDER BY resource_id, key");
  const allProtectionsByType = sql("SELECT * FROM protected_places WHERE workspace_id = ? AND resource_type = ? ORDER BY protected_at, resource_id");
  const allProtectionsByWorkspace = sql("SELECT * FROM protected_places WHERE workspace_id = ? ORDER BY protected_at, resource_id");
  const BULK_IN_LIMIT = 128;
  const store = repositoryOf<AccessRepository>(database, {
    grants: (workspace, type, resources) => {
      if (!resources.length) return [];
      if (resources.length > BULK_IN_LIMIT) {
        const wanted = new Set(resources);
        return (allGrantsByType.all(workspace, type) as GrantDbRow[]).filter((row) => wanted.has(row.resource_id)).map(grantRow);
      }
      return (sql(`SELECT * FROM grants WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(resources.length)})
      ORDER BY granted_at, subject_kind, subject_id`).all(workspace, type, ...resources) as GrantDbRow[]).map(grantRow);
    },
    grantedKinds: (workspace, type, kinds) => (sql(`SELECT value AS kind FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM grants WHERE workspace_id = ? AND resource_type = ? AND subject_kind = value)`)
      .all(JSON.stringify(kinds), workspace, type) as { kind: Subject["kind"] }[]).map(row => row.kind),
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
    settings: (workspace, type, resources) => {
      if (!resources.length) return [];
      if (resources.length > BULK_IN_LIMIT) {
        const wanted = new Set(resources);
        return (allSettingsByType.all(workspace, type) as SettingDbRow[]).filter((row) => wanted.has(row.resource_id)).map(settingRow);
      }
      return (sql(`SELECT * FROM resource_settings WHERE workspace_id = ? AND resource_type = ? AND resource_id IN (${marks(resources.length)})
      ORDER BY resource_id, key`).all(workspace, type, ...resources) as SettingDbRow[]).map(settingRow);
    },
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
    protections: (workspace, type, resources) => {
      if (resources && !resources.length) return [];
      if (!resources) {
        const rows = (type ? allProtectionsByType.all(workspace, type) : allProtectionsByWorkspace.all(workspace)) as unknown as ProtectedPlaceDbRow[];
        return rows.map(protectedPlaceRow);
      }
      if (resources.length > BULK_IN_LIMIT) {
        const wanted = new Set(resources);
        const rows = (type ? allProtectionsByType.all(workspace, type) : allProtectionsByWorkspace.all(workspace)) as unknown as ProtectedPlaceDbRow[];
        return rows.filter((row) => wanted.has(row.resource_id)).map(protectedPlaceRow);
      }
      const where = ["workspace_id = ?", ...(type ? ["resource_type = ?"] : []), `resource_id IN (${marks(resources.length)})`];
      return (sql(`SELECT * FROM protected_places WHERE ${where.join(" AND ")} ORDER BY protected_at, resource_id`)
        .all(workspace, ...(type ? [type] : []), ...resources) as unknown as ProtectedPlaceDbRow[]).map(protectedPlaceRow);
    },
    putProtection: (workspace, place) => void putProtection.run(workspace, place.type, place.id, place.approvers, place.reverifyHours, place.exportVerify ? 1 : 0, place.approvalDays, place.by, place.at),
    removeProtection: (workspace, type, resource) => Number(sql("DELETE FROM protected_places WHERE workspace_id = ? AND resource_type = ? AND resource_id = ?").run(workspace, type, resource).changes) > 0,
    parts: (workspace, type, ids) => ids.length ? (sql(`SELECT * FROM resource_parts WHERE workspace_id = ? AND part_type = ? AND id IN (${marks(ids.length)}) ORDER BY created_at, id`)
      .all(workspace, type, ...ids) as unknown as PartDbRow[]).map(partRow) : [],
    partsUnder: (workspace, type, parents) => parents.length ? (sql(`SELECT * FROM resource_parts WHERE workspace_id = ? AND part_type = ? AND parent_id IN (${marks(parents.length)}) ORDER BY created_at, id`)
      .all(workspace, type, ...parents) as unknown as PartDbRow[]).map(partRow) : [],
    putPart: (workspace, part, expectedVersion) => {
      const columns = partColumns(part, expectedVersion + 1);
      if (expectedVersion === 0) {
        return Number(sql(`INSERT INTO resource_parts (workspace_id, part_type, id, parent_id, kind, name, line_json, detail_json, created_by, created_at, changed_by, changed_at, version, removed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, part_type, id) DO NOTHING`).run(workspace, ...columns).changes) > 0;
      }
      const [type, id, parent, kind, name, line, detail, createdBy, createdAt, changedBy, changedAt, version, removedAt] = columns;
      return Number(sql(`UPDATE resource_parts SET parent_id = ?, kind = ?, name = ?, line_json = ?, detail_json = ?, created_by = ?, created_at = ?, changed_by = ?, changed_at = ?,
        version = ?, removed_at = ? WHERE workspace_id = ? AND part_type = ? AND id = ? AND version = ?`)
        .run(parent, kind, name, line, detail, createdBy, createdAt, changedBy, changedAt, version, removedAt, workspace, type, id, expectedVersion).changes) > 0;
    },
    forgetParts: (workspace, type, ids) => {
      if (ids.length) sql(`DELETE FROM resource_parts WHERE workspace_id = ? AND part_type = ? AND id IN (${marks(ids.length)})`).run(workspace, type, ...ids);
    },
  }, { joinMethods: ["grantsOf", "removeGrant"], readJoins: ["grants", "settings", "protections", "parts", "partsUnder"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
