import type { Subject } from "@open-workspace/core/access";
import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import {
  administeredColumns, grantRow, partColumns, partRow, protectedPlaceRow, settingRow, subjectColumns, type GrantDbRow, type PartDbRow, type ProtectedPlaceDbRow, type SettingDbRow,
} from "../schema/access.ts";
import { readerRules } from "./reader-rules.ts";
import { credentialReads, primaryBatchLimit } from "./credential-reads.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresAccess(database: PostgresDatabase): AccessRepository {
  function byResource<T extends { resource_id: string }>(sql: string) {
    const read = async (on: Queryable, workspace: string, type: string, ids: string[]) =>
      (await on.query<T>(sql, [workspace, type, ids])).rows;
    const one = credentialReads(database.primary, async (on, partition, ids) => {
      const [workspace, type] = JSON.parse(partition) as [string, string];
      const groups = new Map<string, T[]>();
      for (const row of await read(on, workspace, type, ids)) {
        const group = groups.get(row.resource_id);
        if (group) group.push(row);
        else groups.set(row.resource_id, [row]);
      }
      return groups;
    });
    return async (on: Queryable, workspace: string, type: string, ids: string[]) => {
      // Preserve the database order across resources for multi-resource reads.
      if (ids.length !== 1) return read(on, workspace, type, ids);
      return await one(on, JSON.stringify([workspace, type]), ids[0]) ?? [];
    };
  }
  const grants = byResource<GrantDbRow>(
    "SELECT * FROM grants WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3) ORDER BY granted_at, subject_kind, subject_id");
  const settings = byResource<SettingDbRow>(
    "SELECT * FROM resource_settings WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = ANY($3) ORDER BY resource_id, key");
  type ReaderStore = AccessRepository & Required<Pick<AccessRepository, "readerRules">>;
  const validated = readerRules(database.primary);
  const store = repositoryOf<ReaderStore>(database, {
    async readerRules(on, workspace, type, ids) {
      if (on === database.primary && ids.length <= primaryBatchLimit) return validated(on, workspace, type, ids);
      // Large listings use set scans. Joined reads stay on the caller's transaction.
      const rows = await grants(on, workspace, type, ids);
      const values = await settings(on, workspace, type, ids);
      return { grants: rows.map(grantRow), settings: values.map(settingRow) };
    },
    grants: async (on, workspace, type, resources) => (await grants(on, workspace, type, resources)).map(grantRow),
    async grantedKinds(on, workspace, type, kinds) {
      // One bounded index probe per registered kind, even when a workspace has millions of grants.
      const rows = await on.query<{ kind: Subject["kind"] }>(`SELECT kind FROM unnest($3::text[]) AS candidate(kind)
        WHERE (SELECT 1 FROM grants WHERE workspace_id = $1 AND resource_type = $2 AND subject_kind = candidate.kind LIMIT 1) IS NOT NULL`,
      [workspace, type, kinds]);
      return rows.rows.map(row => row.kind);
    },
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
    settings: async (on, workspace, type, resources) => (await settings(on, workspace, type, resources)).map(settingRow),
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
    async protections(on, workspace, type, resources) {
      if (resources && !resources.length) return [];
      const values: unknown[] = [workspace];
      const where = ["workspace_id = $1"];
      if (type) { values.push(type); where.push(`resource_type = $${values.length}`); }
      if (resources) { values.push(resources); where.push(`resource_id = ANY($${values.length})`); }
      return (await on.query<ProtectedPlaceDbRow>(`SELECT * FROM protected_places WHERE ${where.join(" AND ")} ORDER BY protected_at, resource_id`, values)).rows.map(protectedPlaceRow);
    },
    async putProtection(on, workspace, place) {
      await on.query(`INSERT INTO protected_places (workspace_id, resource_type, resource_id, approvers, reverify_hours, export_verify, approval_days, protected_by, protected_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (workspace_id, resource_type, resource_id) DO UPDATE SET approvers = excluded.approvers, reverify_hours = excluded.reverify_hours,
          export_verify = excluded.export_verify, approval_days = excluded.approval_days, protected_by = excluded.protected_by, protected_at = excluded.protected_at`,
      [workspace, place.type, place.id, place.approvers, place.reverifyHours, place.exportVerify ? 1 : 0, place.approvalDays, place.by, place.at]);
    },
    async removeProtection(on, workspace, type, resource) {
      return ((await on.query("DELETE FROM protected_places WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3", [workspace, type, resource])).rowCount ?? 0) > 0;
    },
    parts: async (on, workspace, type, ids) => (await on.query<PartDbRow>(
      "SELECT * FROM resource_parts WHERE workspace_id = $1 AND part_type = $2 AND id = ANY($3) ORDER BY created_at, id", [workspace, type, ids])).rows.map(partRow),
    partsUnder: async (on, workspace, type, parents) => (await on.query<PartDbRow>(
      "SELECT * FROM resource_parts WHERE workspace_id = $1 AND part_type = $2 AND parent_id = ANY($3) ORDER BY created_at, id", [workspace, type, parents])).rows.map(partRow),
    async putPart(on, workspace, part, expectedVersion) {
      const columns = partColumns(part, expectedVersion + 1);
      if (expectedVersion === 0) {
        return ((await on.query(`INSERT INTO resource_parts (workspace_id, part_type, id, parent_id, kind, name, line_json, detail_json, created_by, created_at, changed_by, changed_at, version, removed_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (workspace_id, part_type, id) DO NOTHING`, [workspace, ...columns])).rowCount ?? 0) > 0;
      }
      return ((await on.query(`UPDATE resource_parts SET parent_id = $4, kind = $5, name = $6, line_json = $7, detail_json = $8, created_by = $9, created_at = $10, changed_by = $11,
        changed_at = $12, version = $13, removed_at = $14 WHERE workspace_id = $1 AND part_type = $2 AND id = $3 AND version = $15`, [workspace, ...columns, expectedVersion])).rowCount ?? 0) > 0;
    },
    async forgetParts(on, workspace, type, ids) {
      await on.query("DELETE FROM resource_parts WHERE workspace_id = $1 AND part_type = $2 AND id = ANY($3)", [workspace, type, ids]);
    },
  }, { lock: "access", joinMethods: ["grantsOf", "removeGrant"], readJoins: ["readerRules", "grants", "settings", "protections", "parts", "partsUnder"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
