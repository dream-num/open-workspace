import type { ClusterRecord, EndpointRecord, LeaseRecord, NodeRecord, TokenRecord } from "@open-workspace/server-core/cluster/repository";
import type { Migration } from "./migration.ts";

/*
 * The cluster (N2; docs/design/cluster.md, sections 8 and 9): one row for the cluster with its authority, version and
 * features; the roster of machines; and the join tokens. The authority's private key and each token's secret are
 * sealed with the cluster's secret key. Lists are JSON as text, as everywhere else, so the two databases answer alike.
 */

const tables = (big: string) => `
  CREATE TABLE cluster (
    id TEXT PRIMARY KEY,
    singleton INTEGER NOT NULL DEFAULT 1 UNIQUE CHECK (singleton = 1),
    version TEXT NOT NULL,
    features TEXT NOT NULL,
    authority_certificate TEXT NOT NULL,
    authority_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL
  );
  CREATE TABLE cluster_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    roles TEXT NOT NULL,
    address TEXT NOT NULL,
    version TEXT NOT NULL,
    features TEXT NOT NULL,
    state TEXT NOT NULL,
    load TEXT NOT NULL,
    serial TEXT NOT NULL UNIQUE,
    certificate TEXT NOT NULL,
    expires_at ${big} NOT NULL,
    joined_at ${big} NOT NULL,
    heartbeat_at ${big},
    changed_at ${big} NOT NULL,
    token_id TEXT
  );
  CREATE INDEX cluster_nodes_state ON cluster_nodes (state, heartbeat_at);
  CREATE TABLE cluster_tokens (
    id TEXT PRIMARY KEY,
    lookup TEXT NOT NULL UNIQUE,
    secret TEXT NOT NULL,
    roles TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    uses_left INTEGER NOT NULL,
    uses INTEGER NOT NULL,
    revoked_at ${big},
    note TEXT
  );
  CREATE INDEX cluster_tokens_created ON cluster_tokens (created_at);
`;

export const clusterMigration: Migration = { id: 202, name: "the cluster, its roster of machines and its join tokens", sqlite: tables("INTEGER"), postgres: tables("BIGINT") };
export const clusterTables = ["cluster", "cluster_nodes", "cluster_tokens"] as const;

/*
 * Where each process of a machine answers for `api` or `collab` (N5): what the gateway routes to. A row lives as long as
 * its process writes it, and is not moved with the rest by `db:move`: the processes of a machine write theirs again
 * when they start.
 */
const endpoints = (big: string) => `
  CREATE TABLE cluster_endpoints (
    node_id TEXT NOT NULL,
    process TEXT NOT NULL,
    role TEXT NOT NULL,
    address TEXT NOT NULL,
    state TEXT NOT NULL,
    heartbeat_at ${big} NOT NULL,
    PRIMARY KEY (node_id, process, role)
  );
  CREATE INDEX cluster_endpoints_heartbeat ON cluster_endpoints (heartbeat_at);
`;
export const clusterEndpointsMigration: Migration = { id: 214, name: "where each process of a machine of the cluster answers people's requests", sqlite: endpoints("INTEGER"), postgres: endpoints("BIGINT") };

/*
 * The cluster's leases (N7): the upgrade's turn first, held by one machine at a time until it lapses, in the database's
 * time. Like the endpoints, they are not moved by `db:move`: a lease lives only as long as its holder keeps it.
 */
const leases = (big: string) => `
  CREATE TABLE cluster_leases (
    name TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    taken_at ${big} NOT NULL,
    expires_at ${big} NOT NULL
  );
`;
export const clusterLeasesMigration: Migration = { id: 228, name: "the cluster's leases, such as the upgrade's turn", sqlite: leases("INTEGER"), postgres: leases("BIGINT") };

export interface LeaseRow { name: string; holder: string; taken_at: number; expires_at: number }
export const leaseRow = (row: LeaseRow): LeaseRecord => ({ name: row.name, holder: row.holder, takenAt: Number(row.taken_at), expiresAt: Number(row.expires_at) });
/**
 * Takes a lease in one statement, the same in both databases with their own placeholders and clock (`now`, the
 * database's time in milliseconds as the statement runs): written when no one holds it, its holder holds it again, or
 * it lapsed by `at` (the fourth value). A new holder's `taken_at` is the database's time inside the statement, not a
 * time its caller read before, so that a later holder's is never earlier, even after the lease was given back and its
 * row removed; a renewal keeps it. Values: name, holder, until, at.
 */
export const takeLeaseStatement = (mark: (index: number) => string, now: string) => `
  INSERT INTO cluster_leases (name, holder, taken_at, expires_at) VALUES (${mark(1)}, ${mark(2)}, ${now}, ${mark(3)})
  ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at,
    taken_at = CASE WHEN cluster_leases.holder = excluded.holder THEN cluster_leases.taken_at ELSE excluded.taken_at END
  WHERE cluster_leases.holder = excluded.holder OR cluster_leases.expires_at <= ${mark(4)}`;
export const sqliteNow = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
export const postgresNow = "(extract(epoch FROM clock_timestamp()) * 1000)::bigint";

export interface EndpointRow { node_id: string; process: string; role: string; address: string; state: string; heartbeat_at: number }
export const endpointRow = (row: EndpointRow): EndpointRecord => ({
  node: row.node_id, process: row.process, role: row.role as EndpointRecord["role"], address: row.address, state: row.state as EndpointRecord["state"], heartbeatAt: Number(row.heartbeat_at),
});

export interface ClusterRow {
  id: string; version: string; features: string; authority_certificate: string; authority_key: string; fingerprint: string; created_at: number; updated_at: number;
}
export const clusterColumns = "id, version, features, authority_certificate, authority_key, fingerprint, created_at, updated_at";
export const clusterValues = (record: ClusterRecord) => [
  record.id, record.version, JSON.stringify(record.features), record.authority.certificate, record.authority.sealedKey, record.fingerprint, record.createdAt, record.updatedAt,
];
export const clusterRow = (row: ClusterRow): ClusterRecord => ({
  id: row.id, version: row.version, features: JSON.parse(row.features), authority: { certificate: row.authority_certificate, sealedKey: row.authority_key },
  fingerprint: row.fingerprint, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface NodeRow {
  id: string; name: string; roles: string; address: string; version: string; features: string; state: string; load: string; serial: string; certificate: string;
  expires_at: number; joined_at: number; heartbeat_at: number | null; changed_at: number; token_id: string | null;
}
export const nodeColumns = "id, name, roles, address, version, features, state, load, serial, certificate, expires_at, joined_at, heartbeat_at, changed_at, token_id";
export const nodeValues = (node: NodeRecord) => [
  node.id, node.name, JSON.stringify(node.roles), node.address, node.version, JSON.stringify(node.features), node.state, JSON.stringify(node.load), node.serial,
  node.certificate, node.expiresAt, node.joinedAt, node.heartbeatAt ?? null, node.changedAt, node.token ?? null,
];
export const nodeRow = (row: NodeRow): NodeRecord => ({
  id: row.id, name: row.name, roles: JSON.parse(row.roles), address: row.address, version: row.version, features: JSON.parse(row.features),
  state: row.state as NodeRecord["state"], load: JSON.parse(row.load), serial: row.serial, certificate: row.certificate, expiresAt: Number(row.expires_at),
  joinedAt: Number(row.joined_at), ...(row.heartbeat_at !== null ? { heartbeatAt: Number(row.heartbeat_at) } : {}), changedAt: Number(row.changed_at),
  ...(row.token_id !== null ? { token: row.token_id } : {}),
});

export interface TokenRow {
  id: string; lookup: string; secret: string; roles: string; workspace_id: string; created_by: string; created_at: number; expires_at: number;
  uses_left: number; uses: number; revoked_at: number | null; note: string | null;
}
export const tokenColumns = "id, lookup, secret, roles, workspace_id, created_by, created_at, expires_at, uses_left, uses, revoked_at, note";
export const tokenValues = (token: TokenRecord) => [
  token.id, token.lookup, token.sealedSecret, JSON.stringify(token.roles), token.workspace, JSON.stringify(token.createdBy), token.createdAt, token.expiresAt,
  token.usesLeft, token.uses, token.revokedAt ?? null, token.note ?? null,
];
export const tokenRow = (row: TokenRow): TokenRecord => ({
  id: row.id, lookup: row.lookup, sealedSecret: row.secret, roles: JSON.parse(row.roles), workspace: row.workspace_id, createdBy: JSON.parse(row.created_by),
  createdAt: Number(row.created_at), expiresAt: Number(row.expires_at), usesLeft: Number(row.uses_left), uses: Number(row.uses),
  ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}), ...(row.note !== null ? { note: row.note } : {}),
});
