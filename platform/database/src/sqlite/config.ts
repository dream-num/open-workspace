import type { ConfigScope } from "@open-workspace/core/configuration";
import { placePairs, type ConfigRepository, type StoredExceptionOrder, type StoredSetting } from "@open-workspace/server-core/config/repository";
import type { ExceptionOrderRow, SettingRow } from "../schema/config.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const setting = (row: SettingRow): StoredSetting => ({
  scope: row.scope as ConfigScope, scopeId: row.scope_id, key: row.key, value: row.value, lock: row.lock,
  version: row.version, changedBy: row.changed_by, changedAt: row.changed_at,
});
const exceptionOrder = (row: ExceptionOrderRow): StoredExceptionOrder => ({
  workspaceId: row.workspace_id, key: row.key, groupIds: JSON.parse(row.group_ids_json) as string[],
  updatedBy: row.updated_by, updatedAt: Number(row.updated_at), version: Number(row.version),
});
const values = (entry: StoredSetting) => [entry.scope, entry.scopeId, entry.key, entry.value, entry.lock, entry.version, entry.changedBy, entry.changedAt];

export function sqliteConfig(database: SqliteDatabase): ConfigRepository {
  const list = database.prepare("SELECT * FROM config_values WHERE scope = ? AND scope_id = ? ORDER BY key");
  const listAt = database.prepare(`
    SELECT * FROM config_values
    WHERE (scope, scope_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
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
  const getExceptionOrder = database.prepare("SELECT * FROM config_exception_orders WHERE workspace_id = ? AND key = ?");
  const listExceptionOrders = database.prepare("SELECT * FROM config_exception_orders WHERE workspace_id = ? ORDER BY key");
  const putExceptionOrder = database.prepare(`
    INSERT INTO config_exception_orders (workspace_id, key, group_ids_json, updated_by, updated_at, version) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, key) DO UPDATE SET group_ids_json = excluded.group_ids_json, updated_by = excluded.updated_by,
      updated_at = excluded.updated_at, version = excluded.version
  `);
  return repositoryOf<ConfigRepository>(database, {
    list: (scope, scopeId) => (list.all(scope, scopeId) as SettingRow[]).map(setting),
    listAt: (places) => (listAt.all(JSON.stringify(placePairs(places))) as SettingRow[]).map(setting),
    get: (scope, scopeId, key) => { const row = get.get(scope, scopeId, key) as SettingRow | undefined; return row && setting(row); },
    put: (entry) => void put.run(...values(entry)),
    remove: (scope, scopeId, key) => void remove.run(scope, scopeId, key),
    record: (change) => void record.run(...values(change)),
    history: (scope, scopeId, key) => (history.all(scope, scopeId, key) as SettingRow[]).map(setting),
    secret: (id) => { const row = secret.get(id) as { sealed: string; version: number } | undefined; return row && { sealed: row.sealed, version: row.version }; },
    putSecret: (id, sealed, version, now) => void putSecret.run(id, sealed, version, now),
    exceptionOrder: (workspaceId, key) => {
      const row = getExceptionOrder.get(workspaceId, key) as ExceptionOrderRow | undefined;
      return row && exceptionOrder(row);
    },
    listExceptionOrders: (workspaceId) => (listExceptionOrders.all(workspaceId) as ExceptionOrderRow[]).map(exceptionOrder),
    putExceptionOrder: (order) => void putExceptionOrder.run(order.workspaceId, order.key, JSON.stringify(order.groupIds), order.updatedBy, order.updatedAt, order.version),
  }, { joins: true });
}
