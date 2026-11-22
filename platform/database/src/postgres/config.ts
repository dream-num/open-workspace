import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ConfigRepository, StoredSetting } from "@open-workspace/server-core/config/repository";
import type { SettingRow } from "../schema/config.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const setting = (row: SettingRow): StoredSetting => ({
  scope: row.scope as ConfigScope, scopeId: row.scope_id, key: row.key, value: row.value, lock: row.lock,
  version: row.version, changedBy: row.changed_by, changedAt: row.changed_at,
});
const values = (entry: StoredSetting) => [entry.scope, entry.scopeId, entry.key, entry.value, entry.lock, entry.version, entry.changedBy, entry.changedAt];
const columns = "scope, scope_id, key, value, lock, version, changed_by, changed_at";

export function postgresConfig(database: PostgresDatabase): ConfigRepository {
  return repositoryOf<ConfigRepository>(database, {
    list: async (on, scope, scopeId) => (await on.query<SettingRow>("SELECT * FROM config_values WHERE scope = $1 AND scope_id = $2 ORDER BY key", [scope, scopeId])).rows.map(setting),
    async listAt(on, { organization, installation, user, groups }) {
      const result = await on.query<SettingRow>(`SELECT * FROM config_values
        WHERE (scope = 'organization' AND scope_id = $1) OR (scope = 'installation' AND scope_id = $2) OR (scope = 'user' AND scope_id = $3)
          OR (scope = 'group' AND scope_id = ANY($4::text[]))`,
      [organization || null, installation || null, user || null, groups ?? []]);
      return result.rows.map(setting);
    },
    async get(on, scope, scopeId, key) {
      const [row] = (await on.query<SettingRow>("SELECT * FROM config_values WHERE scope = $1 AND scope_id = $2 AND key = $3", [scope, scopeId, key])).rows;
      return row && setting(row);
    },
    async put(on, entry) {
      await on.query(`
        INSERT INTO config_values (${columns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (scope, scope_id, key) DO UPDATE SET value = excluded.value, lock = excluded.lock, version = excluded.version,
          changed_by = excluded.changed_by, changed_at = excluded.changed_at
      `, values(entry));
    },
    async remove(on, scope, scopeId, key) { await on.query("DELETE FROM config_values WHERE scope = $1 AND scope_id = $2 AND key = $3", [scope, scopeId, key]); },
    async record(on, change) { await on.query(`INSERT INTO config_history (${columns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, values(change)); },
    history: async (on, scope, scopeId, key) =>
      (await on.query<SettingRow>("SELECT * FROM config_history WHERE scope = $1 AND scope_id = $2 AND key = $3 ORDER BY id DESC", [scope, scopeId, key])).rows.map(setting),
    async secret(on, id) {
      const [row] = (await on.query<{ sealed: string; version: number }>("SELECT sealed, version FROM secrets WHERE id = $1", [id])).rows;
      return row;
    },
    async putSecret(on, id, sealed, version, now) {
      await on.query(`
        INSERT INTO secrets (id, sealed, version, changed_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed, version = excluded.version, changed_at = excluded.changed_at
      `, [id, sealed, version, now]);
    },
  }, { joins: true });
}
