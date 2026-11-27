import type { ClusterRepository } from "@open-workspace/server-core/cluster/repository";
import {
  clusterColumns, clusterRow, clusterValues, endpointRow, leaseRow, nodeColumns, nodeRow, nodeValues, takeLeaseStatement, tokenColumns, tokenRow, tokenValues,
  type ClusterRow, type EndpointRow, type LeaseRow, type NodeRow, type TokenRow,
} from "../schema/cluster.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/* The cluster in SQLite (schema/cluster.ts). One machine's database, which serves the cluster of one and its optional services. */
export function sqliteCluster(database: SqliteDatabase): ClusterRepository {
  const sql = (text: string) => database.prepare(text);
  const marks = (columns: string) => columns.split(",").map(() => "?").join(", ");
  const cluster = sql("SELECT * FROM cluster LIMIT 1");
  const createCluster = sql(`INSERT INTO cluster (${clusterColumns}) VALUES (${marks(clusterColumns)}) ON CONFLICT DO NOTHING`);
  const updateCluster = sql("UPDATE cluster SET version = ?, features = ?, updated_at = ?");
  const addNode = sql(`INSERT INTO cluster_nodes (${nodeColumns}) VALUES (${marks(nodeColumns)})`);
  const node = sql("SELECT * FROM cluster_nodes WHERE id = ?");
  const bySerial = sql("SELECT * FROM cluster_nodes WHERE serial = ?");
  const nodes = sql("SELECT * FROM cluster_nodes ORDER BY joined_at, id");
  const heartbeat = sql("UPDATE cluster_nodes SET heartbeat_at = ?, load = ? WHERE id = ? AND state IN ('active', 'draining')");
  const setRelease = sql("UPDATE cluster_nodes SET version = ?, features = ? WHERE id = ? AND state IN ('active', 'draining')");
  const setState = sql("UPDATE cluster_nodes SET state = ?, changed_at = ? WHERE id = ? AND state <> 'removed'");
  const forget = sql("DELETE FROM cluster_endpoints WHERE (node_id = ? AND process = ?) OR heartbeat_at < ?");
  const addEndpoint = sql("INSERT INTO cluster_endpoints (node_id, process, role, address, state, heartbeat_at) VALUES (?, ?, ?, ?, ?, ?)");
  const withdraw = sql("DELETE FROM cluster_endpoints WHERE node_id = ? AND process = ?");
  const endpoints = sql("SELECT * FROM cluster_endpoints ORDER BY node_id, role, process");
  const addToken = sql(`INSERT INTO cluster_tokens (${tokenColumns}) VALUES (${marks(tokenColumns)})`);
  const token = sql("SELECT * FROM cluster_tokens WHERE id = ?");
  const byLookup = sql("SELECT * FROM cluster_tokens WHERE lookup = ?");
  const tokens = sql("SELECT * FROM cluster_tokens ORDER BY created_at DESC, id DESC LIMIT ?");
  const spend = sql("UPDATE cluster_tokens SET uses_left = uses_left - 1, uses = uses + 1 WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND uses_left > 0");
  const revoke = sql("UPDATE cluster_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const takeLease = sql(takeLeaseStatement(() => "?"));
  const lease = sql("SELECT * FROM cluster_leases WHERE name = ?");
  const releaseLease = sql("DELETE FROM cluster_leases WHERE name = ? AND holder = ?");
  const leasesOf = sql("SELECT * FROM cluster_leases WHERE substr(name, 1, length(?1)) = ?1 ORDER BY name");
  const forgetLeases = sql("DELETE FROM cluster_leases WHERE substr(name, 1, length(?1)) = ?1 AND expires_at < ?2");
  const oneLease = (row: unknown) => row ? leaseRow(row as LeaseRow) : undefined;
  const now = sql("SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS now");
  const oneNode = (row: unknown) => row ? nodeRow(row as NodeRow) : undefined;
  const oneToken = (row: unknown) => row ? tokenRow(row as TokenRow) : undefined;
  return repositoryOf<ClusterRepository>(database, {
    cluster: () => { const row = cluster.get(); return row ? clusterRow(row as ClusterRow) : undefined; },
    createCluster: (record) => {
      createCluster.run(...clusterValues(record));
      return clusterRow(cluster.get() as ClusterRow);
    },
    updateCluster: (change) => void updateCluster.run(change.version, JSON.stringify(change.features), change.updatedAt),
    addNode: (record) => void addNode.run(...nodeValues(record)),
    node: (id) => oneNode(node.get(id)),
    nodeBySerial: (serial) => oneNode(bySerial.get(serial)),
    nodes: () => (nodes.all() as NodeRow[]).map(nodeRow),
    heartbeat: (id, at, load) => {
      heartbeat.run(at, JSON.stringify(load), id);
      return oneNode(node.get(id));
    },
    setNodeRelease: (id, release) => {
      setRelease.run(release.version, JSON.stringify([...release.features].sort()), id);
      return oneNode(node.get(id));
    },
    setNodeState: (id, state, at) => {
      setState.run(state, at, id);
      return oneNode(node.get(id));
    },
    serve: (node, process, entries, state, at, forgetBefore) => {
      forget.run(node, process, forgetBefore);
      for (const entry of entries) addEndpoint.run(node, process, entry.role, entry.address, state, at);
    },
    withdraw: (node, process) => void withdraw.run(node, process),
    endpoints: () => (endpoints.all() as unknown as EndpointRow[]).map(endpointRow),
    addToken: (record) => void addToken.run(...tokenValues(record)),
    token: (id) => oneToken(token.get(id)),
    tokenByLookup: (lookup) => oneToken(byLookup.get(lookup)),
    tokens: (limit) => (tokens.all(limit) as TokenRow[]).map(tokenRow),
    spendToken: (id, at) => spend.run(id, at).changes > 0,
    revokeToken: (id, at) => {
      revoke.run(at, id);
      return oneToken(token.get(id));
    },
    takeLease: (name, holder, at, until) => {
      takeLease.run(name, holder, at, until);
      return oneLease(lease.get(name))!;
    },
    lease: (name) => oneLease(lease.get(name)),
    releaseLease: (name, holder) => void releaseLease.run(name, holder),
    leases: (prefix) => (leasesOf.all(prefix) as unknown as LeaseRow[]).map(leaseRow),
    forgetLeases: (prefix, before) => Number(forgetLeases.run(prefix, before).changes),
    now: () => (now.get() as { now: number }).now,
  }, { joins: true });
}
