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

/**
 * Where one process of a machine answers for a role that people's requests reach, `api`, `live` or `collab` (N5): what the
 * gateway and the printed configurations of other load balancers route to. Each process keeps its own rows with a
 * heartbeat of its own, so that the processes of one machine come and go apart, and marks them `draining` when it is
 * asked to stop, so that nothing new is sent to it.
 */
export interface EndpointRecord {
  node: string;
  /** The process, `host:pid:random`, as its task leases name it. */
  process: string;
  role: "api" | "collab" | "live";
  /** host:port where the way in reaches it. */
  address: string;
  state: "ready" | "draining";
  heartbeatAt: number;
}

/**
 * A lease of the cluster's (N7): one machine holds it until `expiresAt`, in the database's time, and keeps it by taking
 * it again before then; once it lapses, another may take it. The upgrade's turn is one (`upgrade`), so that only one
 * machine of a cluster is upgraded at a time, and one whose upgrade stopped half way does not hold the others forever.
 */
export interface LeaseRecord {
  name: string;
  /** The machine that holds it, by its id in the roster. */
  holder: string;
  /** When this holder took it; renewing it keeps the time. */
  takenAt: number;
  expiresAt: number;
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
  /**
   * Writes the release and features a machine runs now, as it starts after an upgrade (N7), unless it is removed or
   * left; answers it as it is after.
   */
  setNodeRelease(id: string, release: { version: string; features: string[] }): Promise<NodeRecord | undefined>;
  /** Moves a machine to a state, unless it is removed already; answers it as it is after. */
  setNodeState(id: string, state: NodeState, at: number): Promise<NodeRecord | undefined>;
  /**
   * Keeps what one process serves, as it is now: its rows for those roles written with the time, its rows for other
   * roles gone. Rows of any process silent since `forgetBefore` are forgotten.
   */
  serve(node: string, process: string, entries: { role: EndpointRecord["role"]; address: string }[], state: EndpointRecord["state"], at: number, forgetBefore: number): Promise<void>;
  /** Forgets what one process serves: it stopped. */
  withdraw(node: string, process: string): Promise<void>;
  /** Every process's endpoints, by machine and role. */
  endpoints(): Promise<EndpointRecord[]>;
  addToken(record: TokenRecord): Promise<void>;
  token(id: string): Promise<TokenRecord | undefined>;
  tokenByLookup(lookup: string): Promise<TokenRecord | undefined>;
  /** Newest first. */
  tokens(limit: number): Promise<TokenRecord[]>;
  /** Uses a token once, in one statement, if it is not revoked, not expired and has uses left: two machines never share a one-time token. */
  spendToken(id: string, at: number): Promise<boolean>;
  revokeToken(id: string, at: number): Promise<TokenRecord | undefined>;
  /**
   * Takes the lease `name` for `holder` until `until`, in one statement, if no one holds it, its holder let it lapse
   * (`expiresAt` at or before `at`), or `holder` holds it already, which renews it: two machines never hold it together.
   * A new holder's `takenAt` is the store's own time as the statement runs, so a later holder's is never earlier, and
   * may serve as a fencing token; a renewal keeps it. Answers the lease as it is after, whoever holds it.
   */
  takeLease(name: string, holder: string, at: number, until: number): Promise<LeaseRecord>;
  /** The lease as it is, lapsed or not; `undefined` when no one took it or it was let go. */
  lease(name: string): Promise<LeaseRecord | undefined>;
  /** Lets the lease go, if `holder` still holds it. */
  releaseLease(name: string, holder: string): Promise<void>;
  /** The leases whose names start with `prefix`, lapsed or not, by name. */
  leases(prefix: string): Promise<LeaseRecord[]>;
  /** Forgets the leases whose names start with `prefix` and that lapsed before `before`; answers how many. */
  forgetLeases(prefix: string, before: number): Promise<number>;
  /** The database's time, in milliseconds: leases and heartbeats use it rather than each machine's clock (design, section 5, rule 6). */
  now(): Promise<number>;
  atomically<T>(change: (store: ClusterRepository) => Promise<T>): Promise<T>;
}

export const CLUSTER_REPOSITORY = token<ClusterRepository>("workspace.cluster-repository", "the cluster's roster and tokens");

/** A narrow view of cluster storage. Callers supply an opaque digest, never credentials. */
export interface SharedCooldowns {
  remaining(key: string): Promise<number>;
  extend(key: string, delayMs: number): Promise<number>;
}

export const SHARED_COOLDOWNS = token<SharedCooldowns>("workspace.shared-cooldowns", "shared retry deadlines");

export function sharedCooldowns(store: ClusterRepository): SharedCooldowns {
  const prefix = "cooldown:";
  let sweptAt: number | undefined;
  return {
    async remaining(key) {
      const lease = await store.lease(prefix + key);
      return lease ? Math.max(0, lease.expiresAt - await store.now()) : 0;
    },
    async extend(key, delayMs) {
      const at = await store.now();
      const until = at + delayMs;
      // Use the proposed deadline as both the takeover threshold and the
      // holder identity. The atomic lease upsert can replace a shorter
      // deadline, and a same-holder renewal can only write the same value.
      const lease = await store.takeLease(prefix + key, String(until), until, until);
      if (sweptAt === undefined || at - sweptAt >= 60_000) {
        sweptAt = at;
        await store.forgetLeases(prefix, at);
      }
      return Math.max(0, lease.expiresAt - at);
    },
  };
}

/** The store in memory, for tests and for a server without a database. */
export function memoryCluster(clock: () => number = Date.now): ClusterRepository {
  let cluster: ClusterRecord | undefined;
  let nodes = new Map<string, NodeRecord>();
  let tokens = new Map<string, TokenRecord>();
  let endpoints: EndpointRecord[] = [];
  let leases = new Map<string, LeaseRecord>();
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
    async setNodeRelease(id, release) {
      const node = nodes.get(id);
      if (!node) return undefined;
      if (node.state === "active" || node.state === "draining") nodes.set(id, { ...node, version: release.version, features: [...release.features].sort() });
      return copy(nodes.get(id)!);
    },
    async setNodeState(id, state, at) {
      const node = nodes.get(id);
      if (!node) return undefined;
      if (node.state !== "removed") nodes.set(id, { ...node, state, changedAt: at });
      return copy(nodes.get(id)!);
    },
    async serve(node, process, entries, state, at, forgetBefore) {
      endpoints = endpoints.filter((entry) => !(entry.node === node && entry.process === process) && entry.heartbeatAt >= forgetBefore);
      endpoints.push(...entries.map((entry) => ({ node, process, role: entry.role, address: entry.address, state, heartbeatAt: at })));
    },
    async withdraw(node, process) {
      endpoints = endpoints.filter((entry) => !(entry.node === node && entry.process === process));
    },
    async endpoints() {
      return [...endpoints].sort((left, right) => left.node.localeCompare(right.node) || left.role.localeCompare(right.role) || left.process.localeCompare(right.process)).map(copy);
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
    async takeLease(name, holder, at, until) {
      const found = leases.get(name);
      if (!found || found.holder === holder || found.expiresAt <= at) {
        // A new holder's time is the store's clock as it takes it, never a time its caller read before.
        leases.set(name, { name, holder, takenAt: found?.holder === holder ? found.takenAt : clock(), expiresAt: until });
      }
      return copy(leases.get(name)!);
    },
    async lease(name) { const found = leases.get(name); return found && copy(found); },
    async releaseLease(name, holder) {
      if (leases.get(name)?.holder === holder) leases.delete(name);
    },
    async leases(prefix) {
      return [...leases.values()].filter((lease) => lease.name.startsWith(prefix)).sort((left, right) => left.name.localeCompare(right.name)).map(copy);
    },
    async forgetLeases(prefix, before) {
      let forgotten = 0;
      for (const [name, lease] of leases) if (name.startsWith(prefix) && lease.expiresAt < before) { leases.delete(name); forgotten++; }
      return forgotten;
    },
    async now() { return clock(); },
    async atomically(change) {
      const before = { cluster: copy(cluster), nodes: copy(nodes), tokens: copy(tokens), endpoints: copy(endpoints), leases: copy(leases) };
      try { return await change(store); } catch (error) {
        ({ cluster, nodes, tokens, endpoints, leases } = before);
        throw error;
      }
    },
  };
  return store;
}
