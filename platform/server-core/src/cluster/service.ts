import { randomBytes, randomUUID } from "node:crypto";
import {
  clusterRoles, holdsStores, TOKEN_MINUTES, UNREACHABLE_MS, formatJoinToken, type ClusterRole, type ClusterView, type JoinAnswer, type JoinRefusal,
  type JoinRequest, type NodeConfiguration, type NodeLoad, type NodeView, type TokenView,
} from "@open-workspace/core/cluster";
import { DEFAULT_WORKSPACE, SYSTEM_ACTOR, type Actor, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { AuditRecord, AuditRepository } from "../audit.ts";
import { noticeTopics, type Notices } from "../bus/notices.ts";
import type { Sealer } from "../config/secrets.ts";
import type { Events } from "../events/bus.ts";
import { checkJoinRequest, lookupOf, makeJoinAnswer } from "./join.ts";
import type { ClusterRecord, ClusterRepository, EndpointRecord, NodeRecord, TokenRecord } from "./repository.ts";
import { fingerprintOf, issueCertificate, makeAuthority } from "./x509.ts";

/*
 * The cluster (N2; design, sections 8 and 9): its row with the authority, version and features; the tokens machines
 * join with; joining, with each refusal said and audited (CL-02, CL-08); the roster with heartbeats, from which a
 * machine silent for thirty seconds is shown unreachable and given no new work; leaving; and removing a machine,
 * after which it is refused at once and the tasks it held go back to the queues (CL-04).
 *
 * What a joining machine is given is the configuration of its roles and nothing more: the roles that share the stores
 * get the database, the object store and the secret key; the others get the control listeners they talk to (CL-03).
 */

/** The audit's name for a machine's join, which is not a capability: a machine presents a token, not a person a request. */
export const JOIN = "workspace.cluster.join";
export const LEAVE = "workspace.cluster.leave";
/** The actor of what machines do to the cluster by themselves. */
export const CLUSTER_ACTOR: Actor = { id: "cluster", name: "The cluster", kind: "system" };

const refusalCodes: Record<JoinRefusal, ErrorCode> = {
  token_unknown: "forbidden", token_used: "forbidden", token_expired: "forbidden", token_revoked: "forbidden", role_not_allowed: "forbidden",
  cluster_mismatch: "forbidden", proof_invalid: "forbidden", version_mismatch: "conflict", features_mismatch: "conflict",
  needs_shared_stores: "precondition_failed", name_taken: "conflict",
};

/** A join the cluster refused, with the reason as a code a program reads and a sentence a person reads. */
export class JoinRefused extends WorkspaceError {
  readonly refusal: JoinRefusal;
  constructor(refusal: JoinRefusal, message: string) {
    super(refusalCodes[refusal], message, { detail: { refusal } });
    this.refusal = refusal;
  }
}

export interface ClusterOptions {
  repository: ClusterRepository;
  audit: AuditRepository;
  events?: Events;
  /** Seals the authority's key and the tokens' secrets with the cluster's secret key. */
  sealer: Sealer;
  /** What this machine runs: a machine that joins must run the same. */
  version: string;
  features: string[];
  /** A store role needs a shared notification path as well as shared data. */
  stores: ClusterStores;
  /** The settings the roles that share the stores are given, as the variables the server reads. */
  handOver(roles: ClusterRole[]): Record<string, string> | Promise<Record<string, string>>;
  /** Gives back to the queues what a machine held, for others to take: answers how many tasks. */
  release?(node: string, at: number): Promise<number>;
  /** This machine's id in the roster, when it is a member: it does not count as another machine running. */
  self?: string;
  /** The time; the database's by default (design, section 5, rule 6). */
  now?(): Promise<number> | number;
  /**
   * The notices between machines (N3): each change of the roster is told on them, so that whoever reads the roster,
   * the gateway, a machine that was removed, an optional service's agent, reads it again at once rather than at its
   * next reload or heartbeat (design, section 9). Without them, the readers find changes at their own pace.
   */
  notices?: Notices;
}

export type Cluster = ReturnType<typeof createClusterService>;

/** One process that answers people's requests for a role: its machine, the machine's name, and host:port. */
export interface Endpoint { node: string; name: string; address: string }
/** Where the way in sends people's requests, by role (N5). */
export interface Routes { api: Endpoint[]; collab: Endpoint[]; live?: Endpoint[] }

const iso = (at: number) => new Date(at).toISOString();
const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && [...left].sort().every((value, at) => value === [...right].sort()[at]);

interface ClusterStores {
  database: string;
  objects: string;
  bus: "memory" | "redis";
}

export function sharedStores(stores: ClusterStores) {
  return stores.database === "postgres" && stores.objects === "s3" && stores.bus === "redis";
}

const sharedStoreRequirement = "Store roles require PostgreSQL, S3-compatible storage and a shared Redis bus (WORKSPACE_BUS).";

export function createClusterService(options: ClusterOptions) {
  const { repository, sealer } = options;
  const features = [...new Set(options.features)].sort();
  const now = async () => options.now ? await options.now() : await repository.now();
  const shared = sharedStores(options.stores);

  /*
   * The roster's changes, told on the bus. A notice is a hint (design, section 5, rule 7): a reader that misses one
   * finds the change at its next reload. Each one told here or heard from another machine moves this process's count
   * on, so that a reader that asks whether anything changed since its last answer is answered at once when it did.
   */
  const instance = randomUUID();
  let sequence = 0;
  const waiting = new Set<() => void>();
  options.notices?.on(noticeTopics.roster, () => {
    sequence += 1;
    for (const wake of [...waiting]) wake();
  });
  const changed = (node: string) => options.notices?.notify(noticeTopics.roster, node);
  /** What each process of this one's serves, as last written, so that only a change is told. */
  const served = new Map<string, string>();
  const contextIn = (workspace: string, actor: Actor = CLUSTER_ACTOR): ExecutionContext =>
    ({ workspace, actor, scopes: [], channel: "http", requestId: randomUUID() });
  async function audit(workspace: string, capability: string, outcome: AuditRecord["outcome"], cluster: NonNullable<AuditRecord["operation"]>["cluster"], actor: Actor = CLUSTER_ACTOR, channel: AuditRecord["channel"] = "http") {
    await options.audit.add({ id: randomUUID(), workspace, at: await now(), actor, channel, capability, outcome, requestId: randomUUID(), operation: { service: "workspace", cluster } });
  }

  /** The cluster's row, made with a new authority the first time. Every installation is a cluster of one at first. */
  async function ensure(): Promise<ClusterRecord> {
    const existing = await repository.cluster();
    if (existing) return existing;
    const id = randomBytes(16).toString("base64url");
    const at = await now();
    const authority = makeAuthority(id, at);
    return await repository.createCluster({
      id, version: options.version, features, authority: { certificate: authority.certificate, sealedKey: sealer.seal(authority.privateKey) },
      fingerprint: fingerprintOf(authority.certificate), createdAt: at, updatedAt: at,
    });
  }

  /**
   * Makes the cluster's version and features this machine's when no other machine that holds the stores, active and
   * reachable, runs another: a single machine upgraded or given other features carries the cluster with it, and so
   * does the last machine of a cluster upgraded one at a time (N7), since each wrote what it runs when it started
   * (`arrive`). While others run something else, the cluster stays as it is, and a machine that joins must run that.
   * The machines that hold the stores share the schema and speak to each other; a gateway or an optional service is
   * reached through the control listener only, and does not hold the cluster's release back.
   */
  async function adopt(self?: string): Promise<ClusterRecord> {
    const cluster = await ensure();
    if (cluster.version === options.version && sameSet(cluster.features, features)) return cluster;
    const at = await now();
    const others = (await repository.nodes()).filter((node) => node.id !== self && node.state === "active" && (node.heartbeatAt ?? 0) > at - UNREACHABLE_MS
      && holdsStores(node.roles) && (node.version !== options.version || !sameSet(node.features, features)));
    if (others.length) return cluster;
    await repository.updateCluster({ version: options.version, features, updatedAt: at });
    return { ...cluster, version: options.version, features, updatedAt: at };
  }

  const authority = async () => {
    const cluster = await ensure();
    return { certificate: cluster.authority.certificate, privateKey: sealer.open(cluster.authority.sealedKey) };
  };

  const reachable = (node: NodeRecord, at: number) => node.state === "active" && (node.heartbeatAt ?? node.joinedAt) > at - UNREACHABLE_MS;
  const nodeView = (node: NodeRecord, at: number): NodeView => ({
    id: node.id, name: node.name, roles: node.roles, address: node.address, version: node.version, features: node.features, state: node.state,
    reachable: reachable(node, at), load: node.load, joinedAt: iso(node.joinedAt), ...(node.heartbeatAt !== undefined ? { heartbeatAt: iso(node.heartbeatAt) } : {}),
    ...(node.state === "removed" || node.state === "left" ? { removedAt: iso(node.changedAt) } : {}),
    certificate: { serial: node.serial, expiresAt: iso(node.expiresAt) },
  });
  const tokenView = (token: TokenRecord, at: number): TokenView => ({
    id: token.id, roles: token.roles, createdAt: iso(token.createdAt), createdBy: token.createdBy, expiresAt: iso(token.expiresAt),
    usesLeft: token.usesLeft, uses: token.uses, ...(token.note ? { note: token.note } : {}),
    state: token.revokedAt !== undefined ? "revoked" : token.usesLeft <= 0 ? "used" : token.expiresAt <= at ? "expired" : "usable",
  });

  /** Check the name while holding the roster lock, before spending a token or issuing a certificate. */
  async function requireFreeName(store: ClusterRepository, name: string) {
    if ((await store.nodes()).some(node => node.name === name && (node.state === "active" || node.state === "draining"))) {
      throw new JoinRefused("name_taken", `A machine named ${name} is in the cluster already. Give this one another name, or remove that one first.`);
    }
  }

  /** A machine's certificate and its row in the roster, for a machine that joins and for the one `init` makes the first. */
  async function admit(store: ClusterRepository, claims: { name: string; roles: ClusterRole[]; address: string; version: string; features: string[]; publicKey: string }, at: number, token?: string) {
    const id = randomUUID();
    const host = claims.address.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    const issued = issueCertificate(await authority(), { node: id, publicKey: claims.publicKey, names: [host] }, at);
    const node: NodeRecord = {
      id, name: claims.name, roles: claims.roles, address: claims.address, version: claims.version, features: [...claims.features].sort(), state: "active", load: {},
      serial: issued.serial, certificate: issued.certificate, expiresAt: issued.expiresAt, joinedAt: at, heartbeatAt: at, changedAt: at, ...(token ? { token } : {}),
    };
    await store.addNode(node);
    return node;
  }

  /** Where a machine's events and audit records go: the organization its token was made in. */
  const workspaceOf = async (node: NodeRecord) => (node.token && (await repository.token(node.token))?.workspace) || DEFAULT_WORKSPACE;

  /** The control listeners of the machines that hold the stores: where a machine without them sends its heartbeat. */
  const active = async (at: number) => (await repository.nodes()).filter(node => reachable(node, at));
  async function controlPeers(at: number) {
    const peers = (await active(at)).filter(node => holdsStores(node.roles));
    return { control: peers.map(node => node.address), callers: [...new Set(peers.map(node => node.serial))] };
  }

  // Use the same roster and clock for all pools. Reading the roster once per
  // role would multiply database traffic as the number of roles grows.
  async function poolsFor(at: number, nodes: NodeRecord[]): Promise<Routes> {
    const machines = new Map(nodes.map(node => [node.id, node]));
    const pools: Required<Routes> = { api: [], collab: [], live: [] };
    for (const entry of await repository.endpoints()) {
      const machine = machines.get(entry.node);
      if (!machine || entry.state !== "ready" || entry.heartbeatAt <= at - UNREACHABLE_MS) continue;
      if (!machine.roles.includes(entry.role)) continue;
      // Older gateways can coexist with processes registering newer roles.
      if (entry.role !== "api" && entry.role !== "collab" && entry.role !== "live") continue;
      pools[entry.role].push({ node: entry.node, name: machine.name, address: entry.address });
    }
    return pools.live.length ? pools : { api: pools.api, collab: pools.collab };
  }

  const service = {
    ensure, adopt, authority,
    shared,

    /**
     * This machine as it starts (N7; design, section 11): what it runs is written in its row, so that the others, the
     * migrations' checks and the cluster's version follow an upgrade, and the cluster's version becomes this one's
     * once every other machine runs it too. While a cluster is upgraded one machine at a time, two releases run side
     * by side; a machine that would make a third is refused with the machines to upgrade first.
     */
    async arrive(): Promise<ClusterRecord> {
      const self = options.self;
      if (!self) return await adopt();
      const at = await now();
      const others = (await repository.nodes()).filter((node) => node.id !== self && reachable(node, at) && holdsStores(node.roles));
      const releases = [...new Set([options.version, ...others.map((node) => node.version)])];
      if (releases.length > 2) {
        const running = releases.filter((release) => release !== options.version)
          .map((release) => `${release} on ${others.filter((node) => node.version === release).map((node) => node.name).join(", ")}`);
        throw new WorkspaceError("conflict", `This machine runs ${options.version}, and the cluster's machines run ${running.join(" and ")}: two releases run side by side while a cluster is upgraded one machine at a time, never three. Bring the machines of the older release to one of the others first.`);
      }
      await repository.setNodeRelease(self, { version: options.version, features });
      return await adopt(self);
    },

    async view(): Promise<ClusterView> {
      const cluster = await adopt(options.self);
      const at = await now();
      return {
        id: cluster.id, version: cluster.version, features: cluster.features, fingerprint: cluster.fingerprint,
        stores: { database: options.stores.database, objects: options.stores.objects, shared }, createdAt: iso(cluster.createdAt),
        nodes: (await repository.nodes()).map((node) => nodeView(node, at)),
      };
    },

    async createToken(context: ExecutionContext, input: { roles: ClusterRole[]; expiresInMinutes?: number; uses?: number; note?: string }) {
      const cluster = await adopt(options.self);
      const roles = [...new Set(input.roles)];
      if (!roles.length || roles.some((role) => !clusterRoles.includes(role))) throw new WorkspaceError("invalid_input", `Name the roles a machine may run with it: ${clusterRoles.join(", ")}.`);
      if (holdsStores(roles) && !shared) {
        throw new WorkspaceError("precondition_failed", sharedStoreRequirement);
      }
      const at = await now();
      const secret = randomBytes(32).toString("base64url");
      const record: TokenRecord = {
        id: randomUUID(), lookup: lookupOf(secret), sealedSecret: sealer.seal(secret), roles, workspace: context.workspace,
        createdBy: { id: context.actor.id, name: context.actor.name }, createdAt: at, expiresAt: at + (input.expiresInMinutes ?? TOKEN_MINUTES) * 60_000,
        usesLeft: input.uses ?? 1, uses: 0, ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      };
      await repository.atomically(async (store) => {
        await store.addToken(record);
        await options.events?.publish(context, "workspace.cluster.token.created", { id: record.id, roles }, { subject: record.id });
      });
      return { token: formatJoinToken({ cluster: cluster.id, secret, fingerprint: cluster.fingerprint }), view: tokenView(record, at) };
    },

    async listTokens(limit = 50) {
      const at = await now();
      return (await repository.tokens(limit)).map((token) => tokenView(token, at));
    },

    async revokeToken(context: ExecutionContext, id: string) {
      return await repository.atomically(async (store) => {
        const before = await store.token(id);
        if (!before) throw new WorkspaceError("not_found", `There is no join token ${id}. workspace.cluster.token.list names them.`, { hintCapabilities: ["workspace.cluster.token.list"] });
        const after = (await store.revokeToken(id, await now()))!;
        if (before.revokedAt === undefined) await options.events?.publish(context, "workspace.cluster.token.revoked", { id, roles: after.roles }, { subject: id });
        return tokenView(after, await now());
      });
    },

    /** A machine presents its token. Answers what it is given, or refuses with the reason; both are audited. */
    async join(request: JoinRequest, from?: string): Promise<JoinAnswer> {
      const cluster = await adopt(options.self);
      const claims = request?.claims;
      if (!claims || typeof claims.name !== "string" || !Array.isArray(claims.roles) || typeof claims.address !== "string" || typeof claims.version !== "string"
        || !Array.isArray(claims.features) || typeof claims.publicKey !== "string" || typeof claims.exchangeKey !== "string" || typeof claims.nonce !== "string"
        || typeof request.lookup !== "string" || typeof request.proof !== "string" || typeof request.possession !== "string") {
        throw new WorkspaceError("invalid_input", "That is not a join request. Join with ows join <address> --token <token>.");
      }
      const name = claims.name.trim();
      const roles = [...new Set(claims.roles)] as ClusterRole[];
      let workspace = DEFAULT_WORKSPACE;
      let tokenId: string | undefined;
      const said = { name, roles, ...(from ? { from } : {}) };
      const refuse = async (refusal: JoinRefusal, message: string): Promise<never> => {
        await audit(workspace, JOIN, refusalCodes[refusal], { ...said, refusal, ...(tokenId ? { token: tokenId } : {}) });
        throw new JoinRefused(refusal, message);
      };
      if (!name || name.length > 120 || ((roles.includes("search") || roles.includes("live")) && roles.length > 1) || !roles.length || roles.some((role) => !clusterRoles.includes(role)) || !/^[^\s/]+:\d{1,5}$/.test(claims.address)) {
        throw new WorkspaceError("invalid_input", `A machine joins with a name, one or more of the roles ${clusterRoles.join(", ")}, and the host:port the others reach it at.`);
      }
      if (request.cluster !== cluster.id) return refuse("cluster_mismatch", "The token was made by another cluster. Make one in Admin › Cluster of the cluster this machine should join.");
      const token = await repository.tokenByLookup(request.lookup);
      if (!token) return refuse("token_unknown", "This cluster made no such token. Make one in Admin › Cluster, or with ows token create.");
      workspace = token.workspace;
      tokenId = token.id;
      let secret: string;
      try { secret = sealer.open(token.sealedSecret); } catch { return refuse("token_unknown", "This token can no longer be read: the cluster's secret key changed. Make a new one."); }
      if (!checkJoinRequest(request, secret)) return refuse("proof_invalid", "The request does not prove that the machine holds the token, or the key it asks a certificate for.");
      const at = await now();
      if (token.revokedAt !== undefined) return refuse("token_revoked", "The token was revoked. Make a new one.");
      if (token.expiresAt <= at) return refuse("token_expired", `The token expired at ${iso(token.expiresAt)}. Make a new one.`);
      if (token.usesLeft <= 0) return refuse("token_used", "The token was used already; each is used once unless made for more. Make a new one.");
      const extra = roles.filter((role) => !token.roles.includes(role));
      if (extra.length) return refuse("role_not_allowed", `The token allows ${token.roles.join(", ")}, not ${extra.join(", ")}. Make a token for the roles this machine runs.`);
      if (claims.version !== cluster.version) return refuse("version_mismatch", `The cluster runs version ${cluster.version} and this machine ${claims.version}. Install ${cluster.version} on it, then join.`);
      const mine = [...new Set(claims.features)].sort();
      if (!sameSet(mine, cluster.features)) {
        const missing = cluster.features.filter((feature) => !mine.includes(feature));
        const more = mine.filter((feature) => !cluster.features.includes(feature));
        return refuse("features_mismatch", `The cluster's features differ from this machine's.${missing.length ? ` It lacks ${missing.join(", ")}.` : ""}${more.length ? ` It has ${more.join(", ")}, which the cluster does not.` : ""} Choose the same features, then join.`);
      }
      if (holdsStores(roles) && !shared) return refuse("needs_shared_stores", sharedStoreRequirement);
      const node = await repository.atomically(async (store) => {
        await requireFreeName(store, name);
        // A token can expire while waiting for a concurrent join on another API.
        const admittedAt = options.now ? await options.now() : await store.now();
        if (token.expiresAt <= admittedAt) throw new JoinRefused("token_expired", `The token expired at ${iso(token.expiresAt)}. Make a new one.`);
        if (!await store.spendToken(token.id, admittedAt)) throw new JoinRefused("token_used", "The token was used already; each is used once unless made for more. Make a new one.");
        const admitted = await admit(store, { name, roles, address: claims.address, version: claims.version, features: mine, publicKey: claims.publicKey }, admittedAt, token.id);
        await options.events?.publish(contextIn(workspace), "workspace.cluster.node.joined", { id: admitted.id, name, roles }, { subject: admitted.id });
        return admitted;
      }).catch(async (error: unknown) => {
        if (error instanceof JoinRefused) await audit(workspace, JOIN, refusalCodes[error.refusal], { ...said, refusal: error.refusal, token: token.id });
        throw error;
      });
      await audit(workspace, JOIN, "done", { ...said, node: node.id, token: token.id });
      changed(node.id);
      const configuration: NodeConfiguration = {
        environment: holdsStores(roles) ? await options.handOver(roles) : {},
        control: (await controlPeers(at)).control,
      };
      const keys = await authority();
      return makeJoinAnswer({ node: node.id, cluster: cluster.id, authority: keys.certificate, authorityKey: keys.privateKey, certificate: node.certificate, configuration, claims });
    },

    /** The first machine of a cluster, which `init` registers with the stores it was started on: no token. */
    async registerFirst(claims: { name: string; roles: ClusterRole[]; address: string; publicKey: string }, actor: Actor = SYSTEM_ACTOR,
      install?: (first: { cluster: ClusterRecord; node: NodeRecord; authority: string }) => void | Promise<void>) {
      if (holdsStores(claims.roles) && !shared) throw new WorkspaceError("precondition_failed", sharedStoreRequirement);
      const cluster = await adopt();
      const at = await now();
      const node = await repository.atomically(async store => {
        await requireFreeName(store, claims.name);
        return admit(store, { ...claims, version: options.version, features }, at);
      });
      const first = { cluster, node, authority: cluster.authority.certificate };
      try {
        await audit(DEFAULT_WORKSPACE, JOIN, "done", { node: node.id, name: claims.name, roles: claims.roles }, actor, "cli");
        await install?.(first);
      } catch (error) {
        // Only this registration can be abandoned. Never reclaim another machine by its name.
        await service.leave(node.id);
        throw error;
      }
      changed(node.id);
      return first;
    },

    /** A heartbeat with the machine's load. A machine that was removed is told so, and stops. */
    async heartbeat(id: string, load: NodeLoad = {}) {
      const node = await repository.heartbeat(id, await now(), load);
      if (!node) throw new WorkspaceError("not_found", "This machine is not in the cluster's roster.");
      if (node.state === "removed" || node.state === "left") throw new WorkspaceError("forbidden", "This machine was removed from the cluster. Join again with a new token to come back.");
      return node;
    },

    /** The machine a certificate's serial names, while it may act: active or draining, and its certificate holding. */
    async authenticate(serial: string) {
      const node = await repository.nodeBySerial(serial.toUpperCase());
      if (!node || (node.state !== "active" && node.state !== "draining") || node.expiresAt <= await now()) return undefined;
      return node;
    },

    /** The machines that may be given work of a role now: active, and heard from within thirty seconds. */
    async routable(role: ClusterRole) {
      const at = await now();
      return (await repository.nodes()).filter((node) => node.roles.includes(role) && reachable(node, at));
    },

    /** A machine drains: it takes nothing new. Then it leaves, and what it still held goes back to the queues. */
    async drain(id: string) {
      const drained = await repository.setNodeState(id, "draining", await now());
      changed(id);
      return drained;
    },
    async leave(id: string) {
      const at = await now();
      const node = await repository.node(id);
      if (!node || node.state === "removed" || node.state === "left") return node;
      const workspace = await workspaceOf(node);
      const left = await repository.atomically(async (store) => {
        const after = (await store.setNodeState(id, "left", at))!;
        await options.events?.publish(contextIn(workspace), "workspace.cluster.node.left", { id, name: node.name, roles: node.roles }, { subject: id });
        return after;
      });
      changed(id);
      await options.release?.(id, at);
      await audit(workspace, LEAVE, "done", { node: id, name: node.name, roles: node.roles });
      return left;
    },

    /** Removes a machine while it runs: refused at once by the others, its tasks back to the queues. */
    async remove(context: ExecutionContext, id: string) {
      const at = await now();
      const removed = await repository.atomically(async (store) => {
        const node = await store.node(id);
        if (!node) throw new WorkspaceError("not_found", `There is no machine ${id} in the cluster. workspace.cluster.get lists them.`, { hintCapabilities: ["workspace.cluster.get"] });
        if (node.state === "removed") return node;
        const after = (await store.setNodeState(id, "removed", at))!;
        await options.events?.publish(context, "workspace.cluster.node.removed", { id, name: node.name, roles: node.roles }, { subject: id });
        return after;
      });
      // The machine hears it at once and stops; the others refuse it already, as they ask the roster on each call.
      changed(id);
      await options.release?.(id, at);
      return nodeView(removed, at);
    },

    /**
     * What one process of a machine serves, written with its heartbeat (N5): `ready`, or `draining` once it was asked to
     * stop. Rows of processes silent for an hour are forgotten as it writes.
     */
    async serve(node: string, process: string, entries: { role: EndpointRecord["role"]; address: string }[], state: EndpointRecord["state"] = "ready") {
      const at = await now();
      await repository.serve(node, process, entries, state, at, at - 3_600_000);
      const key = `${node}\n${process}`;
      const written = JSON.stringify([state, entries]);
      if (served.get(key) !== written) {
        served.set(key, written);
        changed(node);
      }
    },
    /** A process stopped: nothing is sent to it any more. */
    async withdraw(node: string, process: string) {
      await repository.withdraw(node, process);
      served.delete(`${node}\n${process}`);
      changed(node);
    },
    /**
     * Where people's requests for a role may be sent now: the processes that are ready and heard from within thirty
     * seconds, on machines that are active and reachable. A machine draining, removed or silent has none.
     */
    async endpoints(role: EndpointRecord["role"]) {
      const at = await now();
      return (await poolsFor(at, await active(at)))[role] ?? [];
    },
    async routes() {
      const at = await now();
      return poolsFor(at, await active(at));
    },
    async roster() {
      const at = await now();
      const machines = await active(at);
      const nodes = Object.fromEntries(clusterRoles.map(role => [
        role, machines.filter(node => node.roles.includes(role)).map(({ id, name, address, load }) => ({ id, name, address, load })),
      ]));
      return { nodes, routes: await poolsFor(at, machines) };
    },

    /**
     * Calls `listener` with a machine's id each time the roster changes, from this machine or another, and with
     * `undefined` when changes may have been missed (the bus was down). Answers the function that stops it.
     */
    watch(listener: (node: string | undefined) => void): () => void {
      return options.notices?.on(noticeTopics.roster, listener) ?? (() => undefined);
    },
    /**
     * Whether the roster changed since `since`, which a previous answer gave: at once when it did, else once it does,
     * else `changed: false` after `waitMs` or when `signal` aborts. An answer of another process, or none, counts as a
     * change, so that a reader that turns to another machine reads the roster again.
     */
    async changes(since: string | undefined, waitMs: number, signal?: AbortSignal): Promise<{ changed: boolean; since: string }> {
      const mark = () => `${instance}:${sequence}`;
      if (since !== mark()) return { changed: true, since: mark() };
      // Without notices nothing wakes it: it answers after `waitMs`, and the reader reads the roster again then.
      if (signal?.aborted || waitMs <= 0) return { changed: false, since };
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        waiting.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
      return { changed: since !== mark(), since: mark() };
    },

    nodeView: async (node: NodeRecord) => nodeView(node, await now()),
    controls: async () => (await controlPeers(await now())).control,
    controlPeers: async () => controlPeers(await now()),
  };
  return service;
}
