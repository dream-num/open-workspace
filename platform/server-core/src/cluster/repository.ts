import type { ClusterRole, NodeLoad, NodeState } from "@open-workspace/core/cluster";
import { token } from "../module.ts";

/*
 * The cluster's store (N2): the one cluster row with its authority, version and features, the roster of machines,
 * and the join tokens. Every installation has one cluster; the row is made the first time a server starts. The
 * authority's private key and each token's secret are kept sealed with the cluster's secret key, never in the clear.
 */

export interface ClusterRecord {
  id: string;
  version: string;
  features: string[];
  authority: { certificate: string; sealedKey: string };
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
}

export interface NodeRecord {
  id: string;
  name: string;
  roles: ClusterRole[];
  address: string;
  version: string;
  features: string[];
  state: NodeState;
  load: NodeLoad;
  serial: string;
  certificate: string;
  expiresAt: number;
  joinedAt: number;
  heartbeatAt?: number;
  changedAt: number;
  /** The token it joined with; none for the machine `init` made the cluster's first. */
  token?: string;
}

export interface TokenRecord {
  id: string;
  /** SHA-256 of the secret, base64url: how a joining machine names its token without sending it. */
  lookup: string;
  /** The secret, sealed: the proof a machine sends is checked with it. */
  sealedSecret: string;
  roles: ClusterRole[];
  /** The organization it was made in, where its events and audit records go. */
  workspace: string;
  createdBy: { id: string; name: string };
  createdAt: number;
  expiresAt: number;
  usesLeft: number;
  uses: number;
  revokedAt?: number;
  note?: string;
}

export interface ClusterRepository {
  cluster(): Promise<ClusterRecord | undefined>;
  /** Keeps the cluster's row unless one is there already, and answers the one kept: two servers starting at once agree. */
  createCluster(record: ClusterRecord): Promise<ClusterRecord>;
  updateCluster(change: { version: string; features: string[]; updatedAt: number }): Promise<void>;
  addNode(node: NodeRecord): Promise<void>;
  node(id: string): Promise<NodeRecord | undefined>;
  nodeBySerial(serial: string): Promise<NodeRecord | undefined>;
  /** Every machine, the removed and the departed too, by when they joined. */
  nodes(): Promise<NodeRecord[]>;
  /** Writes a heartbeat for a machine that is active or draining, and answers it as it is after; a removed one is answered unchanged. */
  heartbeat(id: string, at: number, load: NodeLoad): Promise<NodeRecord | undefined>;
  /** Moves a machine to a state, unless it is removed already; answers it as it is after. */
  setNodeState(id: string, state: NodeState, at: number): Promise<NodeRecord | undefined>;
  addToken(record: TokenRecord): Promise<void>;
  token(id: string): Promise<TokenRecord | undefined>;
  tokenByLookup(lookup: string): Promise<TokenRecord | undefined>;
  /** Newest first. */
  tokens(limit: number): Promise<TokenRecord[]>;
  /** Uses a token once, in one statement, if it is not revoked, not expired and has uses left: two machines never share a one-time token. */
  spendToken(id: string, at: number): Promise<boolean>;
  revokeToken(id: string, at: number): Promise<TokenRecord | undefined>;
  /** The database's time, in milliseconds: leases and heartbeats use it rather than each machine's clock (design, section 5, rule 6). */
  now(): Promise<number>;
  atomically<T>(change: (store: ClusterRepository) => Promise<T>): Promise<T>;
}

export const CLUSTER_REPOSITORY = token<ClusterRepository>("workspace.cluster-repository", "the cluster's roster and tokens");

/** The store in memory, for tests and for a server without a database. */
export function memoryCluster(clock: () => number = Date.now): ClusterRepository {
  let cluster: ClusterRecord | undefined;
  let nodes = new Map<string, NodeRecord>();
  let tokens = new Map<string, TokenRecord>();
  const copy = <T>(value: T): T => structuredClone(value);
  const store: ClusterRepository = {
    async cluster() { return cluster && copy(cluster); },
    async createCluster(record) {
      cluster ??= copy(record);
      return copy(cluster);
    },
    async updateCluster(change) {
      if (cluster) cluster = { ...cluster, ...copy(change) };
    },
    async addNode(node) {
      if (nodes.has(node.id)) throw new Error(`There is a node ${node.id} already.`);
      nodes.set(node.id, copy(node));
    },
    async node(id) { const found = nodes.get(id); return found && copy(found); },
    async nodeBySerial(serial) { const found = [...nodes.values()].find((node) => node.serial === serial); return found && copy(found); },
    async nodes() { return [...nodes.values()].sort((left, right) => left.joinedAt - right.joinedAt || left.id.localeCompare(right.id)).map(copy); },
    async heartbeat(id, at, load) {
      const node = nodes.get(id);
      if (!node) return undefined;
      if (node.state === "active" || node.state === "draining") nodes.set(id, { ...node, heartbeatAt: at, load: copy(load) });
      return copy(nodes.get(id)!);
    },
    async setNodeState(id, state, at) {
      const node = nodes.get(id);
      if (!node) return undefined;
      if (node.state !== "removed") nodes.set(id, { ...node, state, changedAt: at });
      return copy(nodes.get(id)!);
    },
    async addToken(record) {
      if (tokens.has(record.id)) throw new Error(`There is a token ${record.id} already.`);
      tokens.set(record.id, copy(record));
    },
    async token(id) { const found = tokens.get(id); return found && copy(found); },
    async tokenByLookup(lookup) { const found = [...tokens.values()].find((entry) => entry.lookup === lookup); return found && copy(found); },
    async tokens(limit) {
      return [...tokens.values()].sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async spendToken(id, at) {
      const found = tokens.get(id);
      if (!found || found.revokedAt !== undefined || found.expiresAt <= at || found.usesLeft <= 0) return false;
      tokens.set(id, { ...found, usesLeft: found.usesLeft - 1, uses: found.uses + 1 });
      return true;
    },
    async revokeToken(id, at) {
      const found = tokens.get(id);
      if (!found) return undefined;
      if (found.revokedAt === undefined) tokens.set(id, { ...found, revokedAt: at });
      return copy(tokens.get(id)!);
    },
    async now() { return clock(); },
    async atomically(change) {
      const before = { cluster: copy(cluster), nodes: copy(nodes), tokens: copy(tokens) };
      try { return await change(store); } catch (error) {
        ({ cluster, nodes, tokens } = before);
        throw error;
      }
    },
  };
  return store;
}
