import type { ClusterRepository } from "@open-workspace/server-core/cluster/repository";
import {
  clusterColumns, clusterRow, clusterValues, nodeColumns, nodeRow, nodeValues, tokenColumns, tokenRow, tokenValues, type ClusterRow, type NodeRow, type TokenRow,
} from "../schema/cluster.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/* The cluster in PostgreSQL (schema/cluster.ts), with SQLite's rules: the database every machine of a cluster shares. */

const placeholders = (columns: string) => columns.split(",").map((_, index) => `$${index + 1}`).join(", ");

export function postgresCluster(database: PostgresDatabase): ClusterRepository {
  const nodeOf = async (on: Queryable, text: string, values: unknown[]) => { const row = (await on.query<NodeRow>(text, values)).rows[0]; return row && nodeRow(row); };
  const tokenOf = async (on: Queryable, text: string, values: unknown[]) => { const row = (await on.query<TokenRow>(text, values)).rows[0]; return row && tokenRow(row); };
  const clusterOf = async (on: Queryable) => { const row = (await on.query<ClusterRow>("SELECT * FROM cluster LIMIT 1")).rows[0]; return row && clusterRow(row); };
  return repositoryOf<ClusterRepository>(database, {
    cluster: (on) => clusterOf(on),
    async createCluster(on, record) {
      await on.query(`INSERT INTO cluster (${clusterColumns}) VALUES (${placeholders(clusterColumns)}) ON CONFLICT DO NOTHING`, clusterValues(record));
      return (await clusterOf(on))!;
    },
    async updateCluster(on, change) {
      await on.query("UPDATE cluster SET version = $1, features = $2, updated_at = $3", [change.version, JSON.stringify(change.features), change.updatedAt]);
    },
    async addNode(on, record) {
      await on.query(`INSERT INTO cluster_nodes (${nodeColumns}) VALUES (${placeholders(nodeColumns)})`, nodeValues(record));
    },
    node: (on, id) => nodeOf(on, "SELECT * FROM cluster_nodes WHERE id = $1", [id]),
    nodeBySerial: (on, serial) => nodeOf(on, "SELECT * FROM cluster_nodes WHERE serial = $1", [serial]),
    nodes: async (on) => (await on.query<NodeRow>("SELECT * FROM cluster_nodes ORDER BY joined_at, id")).rows.map(nodeRow),
    async heartbeat(on, id, at, load) {
      await on.query("UPDATE cluster_nodes SET heartbeat_at = $1, load = $2 WHERE id = $3 AND state IN ('active', 'draining')", [at, JSON.stringify(load), id]);
      return nodeOf(on, "SELECT * FROM cluster_nodes WHERE id = $1", [id]);
    },
    async setNodeState(on, id, state, at) {
      await on.query("UPDATE cluster_nodes SET state = $1, changed_at = $2 WHERE id = $3 AND state <> 'removed'", [state, at, id]);
      return nodeOf(on, "SELECT * FROM cluster_nodes WHERE id = $1", [id]);
    },
    async addToken(on, record) {
      await on.query(`INSERT INTO cluster_tokens (${tokenColumns}) VALUES (${placeholders(tokenColumns)})`, tokenValues(record));
    },
    token: (on, id) => tokenOf(on, "SELECT * FROM cluster_tokens WHERE id = $1", [id]),
    tokenByLookup: (on, lookup) => tokenOf(on, "SELECT * FROM cluster_tokens WHERE lookup = $1", [lookup]),
    tokens: async (on, limit) => (await on.query<TokenRow>("SELECT * FROM cluster_tokens ORDER BY created_at DESC, id DESC LIMIT $1", [limit])).rows.map(tokenRow),
    async spendToken(on, id, at) {
      const changed = await on.query("UPDATE cluster_tokens SET uses_left = uses_left - 1, uses = uses + 1 WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2 AND uses_left > 0", [id, at]);
      return (changed.rowCount ?? 0) > 0;
    },
    async revokeToken(on, id, at) {
      await on.query("UPDATE cluster_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [at, id]);
      return tokenOf(on, "SELECT * FROM cluster_tokens WHERE id = $1", [id]);
    },
    async now(on) {
      return Number((await on.query<{ now: string }>("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now")).rows[0].now);
    },
  }, { lock: "cluster", joins: true });
}
