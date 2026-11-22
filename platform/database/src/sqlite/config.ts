import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ConfigRepository, StoredSetting } from "@open-workspace/server-core/config/repository";
import type { SettingRow } from "../schema/config.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const setting = (row: SettingRow): StoredSetting => ({
  scope: row.scope as ConfigScope, scopeId: row.scope_id, key: row.key, value: row.value, lock: row.lock,
  version: row.version, changedBy: row.changed_by, changedAt: row.changed_at,
});
const values = (entry: StoredSetting) => [entry.scope, entry.scopeId, entry.key, entry.value, entry.lock, entry.version, entry.changedBy, entry.changedAt];

export function sqliteConfig(database: SqliteDatabase): ConfigRepository {
  const list = database.prepare("SELECT * FROM config_values WHERE scope = ? AND scope_id = ? ORDER BY key");
  const listAt = database.prepare(`
    SELECT * FROM config_values
    WHERE (scope = 'organization' AND scope_id = ?) OR (scope = 'installation' AND scope_id = ?) OR (scope = 'user' AND scope_id = ?)
  `);
  const get = database.prepare("SELECT * FROM config_values WHERE scope = ? AND scope_id = ? AND key = ?");
  const put = database.prepare(`
    INSERT INTO config_values (scope, scope_id, key, value, lock, version, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (scope, scope_id, key) DO UPDATE SET value = excluded.value, lock = excluded.lock, version = excluded.version,
      changed_by = excluded.changed_by, changed_at = excluded.changed_at
  `);
  const remove = database.prepare("DELETE FROM config_values WHERE scope = ? AND scope_id = ? AND key = ?");
  const record = database.prepare("INSERT INTO config_history (scope, scope_id, key, value, lock, version, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const history = database.prepare("SELECT * FROM config_history WHERE scope = ? AND scope_id = ? AND key = ? ORDER BY id DESC");
  const secret = database.prepare("SELECT sealed, version FROM secrets WHERE id = ?");
  const putSecret = database.prepare(`
    INSERT INTO secrets (id, sealed, version, changed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed, version = excluded.version, changed_at = excluded.changed_at
  `);
  return repositoryOf<ConfigRepository>(database, {
    list: (scope, scopeId) => (list.all(scope, scopeId) as SettingRow[]).map(setting),
    listAt: ({ organization, installation, user, groups }) => [
      ...(listAt.all(organization || null, installation || null, user || null) as SettingRow[]),
      // A person's groups are few; their values are read beside the others, in the same snapshot.
      ...(groups?.length ? database.prepare(`SELECT * FROM config_values WHERE scope = 'group' AND scope_id IN (${groups.map(() => "?").join(", ")})`).all(...groups) as SettingRow[] : []),
    ].map(setting),
    get: (scope, scopeId, key) => { const row = get.get(scope, scopeId, key) as SettingRow | undefined; return row && setting(row); },
    put: (entry) => void put.run(...values(entry)),
    remove: (scope, scopeId, key) => void remove.run(scope, scopeId, key),
    record: (change) => void record.run(...values(change)),
    history: (scope, scopeId, key) => (history.all(scope, scopeId, key) as SettingRow[]).map(setting),
    secret: (id) => { const row = secret.get(id) as { sealed: string; version: number } | undefined; return row && { sealed: row.sealed, version: row.version }; },
    putSecret: (id, sealed, version, now) => void putSecret.run(id, sealed, version, now),
  }, { joins: true });
}
