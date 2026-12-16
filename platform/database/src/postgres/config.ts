import type { ConfigScope } from "@open-workspace/core/configuration";
import { placePairs, type ConfigRepository, type StoredExceptionOrder, type StoredSetting } from "@open-workspace/server-core/config/repository";
import type { ExceptionOrderRow, SettingRow } from "../schema/config.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";
import { primaryBatch, primaryBatchLimit } from "./credential-reads.ts";

const setting = (row: SettingRow): StoredSetting => ({
  scope: row.scope as ConfigScope, scopeId: row.scope_id, key: row.key, value: row.value, lock: row.lock,
  version: row.version, changedBy: row.changed_by, changedAt: row.changed_at,
});
const exceptionOrder = (row: ExceptionOrderRow): StoredExceptionOrder => ({
  workspaceId: row.workspace_id, key: row.key, groupIds: JSON.parse(row.group_ids_json) as string[],
  updatedBy: row.updated_by, updatedAt: Number(row.updated_at), version: Number(row.version),
});
const values = (entry: StoredSetting) => [entry.scope, entry.scopeId, entry.key, entry.value, entry.lock, entry.version, entry.changedBy, entry.changedAt];
const columns = "scope, scope_id, key, value, lock, version, changed_by, changed_at";

async function readPlaces(on: Queryable, pairs: [string, string][]) {
  // Let the planner see the exact number of keys for ordinary reads. Keep
  // a single JSON parameter for potentially large membership lists.
  if (pairs.length <= 3) {
    const keys = pairs.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`);
    const result = await on.query<SettingRow>(
      `SELECT * FROM config_values WHERE (scope, scope_id) IN (${keys.join(", ")})`, pairs.flat(),
    );
    return result.rows;
  }
  const result = await on.query<SettingRow>(`SELECT * FROM config_values
    WHERE (scope, scope_id) IN (SELECT pair->>0, pair->>1 FROM jsonb_array_elements($1::jsonb) AS pair)`,
  [JSON.stringify(pairs)]);
  return result.rows;
}

// A point lookup can join a snapshot of its place. For other points, ask for
// exactly the named keys. Never multiply the set of names by the set of users.
async function readSettings(on: Queryable, requests: (string | string[])[]) {
  const places = new Set(requests.flatMap(request => typeof request === "string" ? [] : request));
  const pairs = [...places].map(point => JSON.parse(point) as [string, string]);
  const keys = requests.filter(request => typeof request === "string")
    .map(point => JSON.parse(point) as [string, string, string])
    .filter(([scope, id]) => !places.has(JSON.stringify([scope, id])));
  if (!keys.length) return readPlaces(on, pairs);
  if (!pairs.length) {
    const [scope, id] = keys[0];
    if (keys.every(key => key[0] === scope && key[1] === id)) {
      return (await on.query<SettingRow>("SELECT * FROM config_values WHERE scope = $1 AND scope_id = $2 AND key = ANY($3::text[])",
        [scope, id, keys.map(key => key[2])])).rows;
    }
  }
  const values = [keys.map(key => key[0]), keys.map(key => key[1]), keys.map(key => key[2])];
  const snapshots = pairs.length ? `UNION ALL SELECT v.* FROM config_values v
    JOIN unnest($4::text[], $5::text[]) AS asked(scope, scope_id) USING (scope, scope_id)` : "";
  if (pairs.length) values.push(pairs.map(pair => pair[0]), pairs.map(pair => pair[1]));
  return (await on.query<SettingRow>(`SELECT v.* FROM config_values v
    JOIN unnest($1::text[], $2::text[], $3::text[]) AS asked(scope, scope_id, key)
    USING (scope, scope_id, key) ${snapshots}`, values)).rows;
}

export function postgresConfig(database: PostgresDatabase): ConfigRepository {
  const settings = primaryBatch(database.primary, async (on, _partition, requests: (string | string[])[]) => {
    const grouped = new Map<string, SettingRow[]>();
    for (const row of await readSettings(on, requests)) {
      const key = JSON.stringify([row.scope, row.scope_id]);
      const group = grouped.get(key);
      if (group) group.push(row);
      else grouped.set(key, [row]);
    }
    return grouped;
  }, request => typeof request === "string" ? 1 : request.length);
  const options = { lock: "config", reads: ["organization"], joins: true };
  const snapshots = repositoryOf<{ atomically<T>(read: () => Promise<T>): Promise<T> }>(database, {}, { ...options, readOnly: true });
  const config = repositoryOf<ConfigRepository>(database, {
    list: async (on, scope, scopeId) => (await on.query<SettingRow>("SELECT * FROM config_values WHERE scope = $1 AND scope_id = $2 ORDER BY key", [scope, scopeId])).rows.map(setting),
    async listAt(on, places) {
      const pairs = placePairs(places);
      if (!pairs.length) return [];
      if (on !== database.primary || pairs.length > primaryBatchLimit) return (await readPlaces(on, pairs)).map(setting);
      const points = [...new Set(pairs.map(pair => JSON.stringify(pair)))];
      const grouped = await settings(on, "", points);
      return points.flatMap(key => grouped.get(key) ?? []).map(setting);
    },
    async get(on, scope, scopeId, key) {
      const grouped = await settings(on, "", JSON.stringify([scope, scopeId, key]));
      const row = grouped.get(JSON.stringify([scope, scopeId]))?.find(entry => entry.key === key);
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
    async exceptionOrder(on, workspaceId, key) {
      const [row] = (await on.query<ExceptionOrderRow>("SELECT * FROM config_exception_orders WHERE workspace_id = $1 AND key = $2", [workspaceId, key])).rows;
      return row && exceptionOrder(row);
    },
    listExceptionOrders: async (on, workspaceId) =>
      (await on.query<ExceptionOrderRow>("SELECT * FROM config_exception_orders WHERE workspace_id = $1 ORDER BY key", [workspaceId])).rows.map(exceptionOrder),
    async putExceptionOrder(on, order) {
      await on.query(`
        INSERT INTO config_exception_orders (workspace_id, key, group_ids_json, updated_by, updated_at, version) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, key) DO UPDATE SET group_ids_json = excluded.group_ids_json, updated_by = excluded.updated_by,
          updated_at = excluded.updated_at, version = excluded.version
      `, [order.workspaceId, order.key, JSON.stringify(order.groupIds), order.updatedBy, order.updatedAt, order.version]);
    },
  }, options);
  // The joined methods use the snapshot connection, including when an outer transaction already owns it.
  return { ...config, readSnapshot: read => snapshots.atomically(() => read(config)) };
}
