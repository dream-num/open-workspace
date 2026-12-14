import { administrationLeftOut, type CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The cluster and joining (N2; docs/design/cluster.md, sections 8 and 9; decision 0017). Every installation is a
 * cluster: one machine at first, with an id, a certificate authority, a version and a set of features kept in its
 * database. A machine joins with a token an administrator made for the roles it may run, is given a certificate
 * the cluster's authority signed and the configuration its roles need and nothing more, writes a heartbeat into the
 * roster, and is refused at once once it is removed.
 *
 * The capabilities are the host's, for the deployment's administrators, as Admin › Cluster and the command line use
 * them. Joining itself is not a capability: a machine presents a token, not a person a request (`routes.join`).
 */

/** What a machine can run. The first five share the database, the object store and the bus. */
export const clusterRoles = ["api", "collab", "worker", "search", "live", "media", "recorder", "speech", "chat", "llm", "mail", "gateway"] as const;
export type ClusterRole = (typeof clusterRoles)[number];
/** The roles that are given the shared stores and the secret key (design, section 8, "Least privilege per role"). */
export const storeRoles: readonly ClusterRole[] = ["api", "collab", "worker", "search", "live"];
export const holdsStores = (roles: readonly string[]) => roles.some((role) => (storeRoles as readonly string[]).includes(role));

/** A machine writes its heartbeat this often, and one silent for `UNREACHABLE_MS` is shown unreachable and given no new work. */
export const HEARTBEAT_MS = 10_000;
export const UNREACHABLE_MS = 30_000;
/** A token lives an hour and is used once unless its maker says otherwise (decision 0017, item 4). */
export const TOKEN_MINUTES = 60;
export const TOKEN_MAX_MINUTES = 7 * 24 * 60;
export const TOKEN_MAX_USES = 100;

/** The paths of the cluster's way in for machines, on the workspace's own address. */
export const clusterRoutes = {
  /** A machine presents its token here. The answer is signed by the cluster's authority and sealed to the machine. */
  join: "/workspace-api/cluster/join",
} as const;

/** The default port of a machine's control listener, where machines speak to each other with certificates on both sides. */
export const CONTROL_PORT = 3011;

/** A token as it is handed out: `owj_<cluster id>.<secret>.<fingerprint of the cluster's authority>`. */
export const TOKEN_PREFIX = "owj_";
export interface JoinToken { cluster: string; secret: string; fingerprint: string }
const tokenPart = /^[A-Za-z0-9_-]{16,128}$/;
export const formatJoinToken = (token: JoinToken) => `${TOKEN_PREFIX}${token.cluster}.${token.secret}.${token.fingerprint}`;
/** Reads a token, or answers `undefined` for text that is not one. */
export function parseJoinToken(text: string): JoinToken | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(TOKEN_PREFIX)) return undefined;
  const parts = trimmed.slice(TOKEN_PREFIX.length).split(".");
  if (parts.length !== 3 || !parts.every((part) => tokenPart.test(part))) return undefined;
  const [cluster, secret, fingerprint] = parts;
  return { cluster, secret, fingerprint };
}

/**
 * Why a join was refused. Each is said to the machine, written in the audit and shown in Admin. `cluster_mismatch`:
 * the token was made by another cluster. `needs_shared_stores`: a role that shares the stores asked to join a cluster
 * that keeps its data on one machine (SQLite, or files in the data directory).
 */
export const joinRefusals = [
  "token_unknown", "token_used", "token_expired", "token_revoked", "role_not_allowed", "cluster_mismatch",
  "version_mismatch", "features_mismatch", "needs_shared_stores", "proof_invalid", "name_taken",
] as const;
export type JoinRefusal = (typeof joinRefusals)[number];

/** `active` works; `draining` finishes what it holds and takes nothing new; `left` went by itself; `removed` was removed and is refused. */
export type NodeState = "active" | "draining" | "left" | "removed";

export interface NodeLoad {
  /** The machine's load average over a minute, divided by its processors: 1 is fully busy. */
  cpu?: number;
  /** The share of the machine's memory in use, from 0 to 1. */
  memory?: number;
  /** What its roles count themselves: rooms, running tasks, connections. */
  [measure: string]: number | undefined;
}

export interface NodeView {
  id: string;
  name: string;
  roles: ClusterRole[];
  /** Where the other machines reach its control listener, `host:port`. */
  address: string;
  version: string;
  features: string[];
  state: NodeState;
  /** Whether it wrote a heartbeat within the last 30 seconds. Only an active, reachable machine is given work. */
  reachable: boolean;
  load: NodeLoad;
  joinedAt: string;
  heartbeatAt?: string;
  removedAt?: string;
  /** Its certificate, signed by the cluster's authority: the serial the others check, and when it runs out. */
  certificate: { serial: string; expiresAt: string };
}

export interface TokenView {
  id: string;
  roles: ClusterRole[];
  createdAt: string;
  createdBy: { id: string; name: string };
  expiresAt: string;
  /** How many machines may still join with it. */
  usesLeft: number;
  uses: number;
  state: "usable" | "used" | "expired" | "revoked";
  note?: string;
}

export interface ClusterView {
  id: string;
  /** The version every machine runs, and the features every machine has: a machine that differs is refused. */
  version: string;
  features: string[];
  /** The SHA-256 of the authority's certificate, base64url: the last part of every token. */
  fingerprint: string;
  /** What the cluster keeps its data in. Machines that share the stores can join only with PostgreSQL and an object store. */
  stores: { database: string; objects: string; shared: boolean };
  createdAt: string;
  nodes: NodeView[];
}

/* What a joining machine sends and receives (server-core/src/cluster/join.ts makes and reads them). */

export interface JoinRequest {
  cluster: string;
  /** The SHA-256 of the token's secret, base64url: which token, without sending it. */
  lookup: string;
  /** An HMAC-SHA256 of `JSON.stringify(claims)` with the token's secret, base64url: that the machine holds the token. */
  proof: string;
  /** A signature of the same text with the machine's own key: that it holds the key it asks a certificate for. */
  possession: string;
  claims: JoinClaims;
}
export interface JoinClaims {
  name: string;
  roles: ClusterRole[];
  /** Where the others reach it, `host:port`. */
  address: string;
  version: string;
  features: string[];
  /** The machine's public key, SPKI PEM, which the certificate is made for. */
  publicKey: string;
  /** An X25519 public key, SPKI PEM, which the configuration is sealed to. */
  exchangeKey: string;
  nonce: string;
}
export interface JoinAnswer {
  node: string;
  cluster: string;
  /** The authority's certificate, PEM. The machine checks its fingerprint against the token's. */
  authority: string;
  certificate: string;
  /** The configuration its roles need, sealed to its exchange key: AES-256-GCM with a key from X25519 and HKDF. */
  sealed: { key: string; iv: string; data: string; tag: string };
  /** The authority's signature of `JSON.stringify([nonce, node, cluster, certificate, sealed])`, base64url. */
  signature: string;
}
/** What a role is given: settings as the variables the server reads, and the machines it talks to. */
export interface NodeConfiguration {
  environment: Record<string, string>;
  /** The control listeners of the machines that hold the stores, for a machine that has none of its own. */
  control: string[];
}

/* Capabilities and events. */

const base = {
  version: 1, module: "workspace", execution: "inline", openWorld: false, channels: ["http", "cli"],
  leftOut: administrationLeftOut, administrative: true,
} as const;
const roleSchema = { type: "string", enum: clusterRoles } as const;
const nodeSchema = {
  type: "object", required: ["id", "name", "roles", "address", "version", "features", "state", "reachable", "load", "joinedAt", "certificate"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, roles: { type: "array", items: roleSchema },
    address: { type: "string", description: "Where the other machines reach its control listener, host:port." },
    version: { type: "string" }, features: { type: "array", items: { type: "string" } },
    state: { type: "string", enum: ["active", "draining", "left", "removed"] },
    reachable: { type: "boolean", description: "Whether it wrote a heartbeat within the last 30 seconds." },
    load: { type: "object", additionalProperties: { type: "number" }, description: "cpu and memory from 0 to 1, and what its roles count." },
    joinedAt: { type: "string", description: "An ISO 8601 time." }, heartbeatAt: { type: "string", description: "An ISO 8601 time." }, removedAt: { type: "string", description: "An ISO 8601 time." },
    certificate: { type: "object", required: ["serial", "expiresAt"], properties: { serial: { type: "string" }, expiresAt: { type: "string", description: "An ISO 8601 time." } } },
  },
} as const;
const tokenSchema = {
  type: "object", required: ["id", "roles", "createdAt", "createdBy", "expiresAt", "usesLeft", "uses", "state"],
  properties: {
    id: { type: "string" }, roles: { type: "array", items: roleSchema }, createdAt: { type: "string", description: "An ISO 8601 time." },
    createdBy: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    expiresAt: { type: "string", description: "An ISO 8601 time." }, usesLeft: { type: "integer" }, uses: { type: "integer" },
    state: { type: "string", enum: ["usable", "used", "expired", "revoked"] }, note: { type: "string" },
  },
} as const;

export const clusterCapabilities = {
  get: {
    ...base, id: "workspace.cluster.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.cluster" }],
    description: "Reads the cluster this workspace runs on: its id, the version and features every machine must have, the fingerprint of its certificate authority, whether its stores can be shared, and every machine of its roster with roles, address, version, state, load and last heartbeat. For the deployment's administrators.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: {
      type: "object", required: ["id", "version", "features", "fingerprint", "stores", "createdAt", "nodes"],
      properties: {
        id: { type: "string" }, version: { type: "string" }, features: { type: "array", items: { type: "string" } },
        fingerprint: { type: "string", description: "SHA-256 of the authority's certificate, base64url; the last part of every token." },
        stores: { type: "object", required: ["database", "objects", "shared"], properties: { database: { type: "string" }, objects: { type: "string" }, shared: { type: "boolean" } } },
        createdAt: { type: "string", description: "An ISO 8601 time." }, nodes: { type: "array", items: nodeSchema },
      },
    },
  },
  createToken: {
    ...base, id: "workspace.cluster.token.create", kind: "command", effect: "write", idempotent: false, oneTimeResult: true, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "workspace.token", undo: "workspace.cluster.token.revoke" }],
    description: "Makes a token a new machine joins the cluster with, for the roles named: ows join <address> --token <token>. The token is shown once; it lives an hour and is used once unless said otherwise. For the deployment's administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["roles"],
      properties: {
        roles: { type: "array", items: roleSchema, minItems: 1, uniqueItems: true, description: "The roles a machine that joins with it may run." },
        expiresInMinutes: { type: "integer", minimum: 1, maximum: TOKEN_MAX_MINUTES, description: `How long it can be used. Default ${TOKEN_MINUTES}.` },
        uses: { type: "integer", minimum: 1, maximum: TOKEN_MAX_USES, description: "How many machines may join with it. Default 1." },
        note: { type: "string", maxLength: 200, description: "What it is for, shown in the list of tokens." },
      },
    },
    output: { type: "object", required: ["token", "view"], properties: { token: { type: "string", description: "owj_<cluster>.<secret>.<fingerprint>, shown this once." }, view: tokenSchema } },
  },
  listTokens: {
    ...base, id: "workspace.cluster.token.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.token" }],
    description: "Lists the cluster's join tokens, newest first, each with its roles, maker, expiry, uses left and whether it can still be used. Never the tokens themselves. For the deployment's administrators.",
    input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } },
    output: { type: "array", items: tokenSchema },
  },
  revokeToken: {
    ...base, id: "workspace.cluster.token.revoke", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "revoke", resource: "workspace.token" }],
    description: "Revokes a join token so that no machine can join with it any more. Machines that joined with it stay. For the deployment's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: tokenSchema,
  },
  removeNode: {
    ...base, id: "workspace.cluster.node.remove", kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "remove_member", resource: "workspace.node" }],
    description: "Removes a machine from the cluster while it runs: its certificate is revoked, the other machines refuse it at once, the tasks it held go back to the queues for others, and it stops at its next heartbeat. It must join again with a new token to come back. For the deployment's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: nodeSchema,
  },
  enable: {
    ...base, id: "workspace.cluster.enable", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "enable", resource: "workspace.cluster" }],
    description: "Turns this one-machine installation into the first machine of a cluster (ows cluster enable). It checks that the PostgreSQL database, the S3-compatible object store and the bus named answer, that the database holds no other workspace, that nothing kept here cannot move, and that this machine's environment does not set other stores; with check it stops there and answers the checks. Otherwise the server moves the data, the files and the settings to those stores the next time it starts, and becomes the cluster's first machine, ready for tokens; on the command line, with the server stopped, the move is made at once. Answers the checks, what happens next and, once moved, the cluster and this machine. For the deployment's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        database: { type: "string", maxLength: 2000, description: "The empty PostgreSQL database to move into, postgres://user:password@host:5432/name. Leave out on an installation that is on PostgreSQL already." },
        objects: { type: "string", maxLength: 2000, description: "The S3-compatible object store, s3://[key:secret@]bucket[/prefix][?endpoint=https://…&region=…&path-style=true]. Leave out on an installation whose files are in one already." },
        bus: { type: "string", maxLength: 2000, description: "The bus every machine shares, one or more redis:// or rediss:// addresses of Valkey separated by commas. Leave out where WORKSPACE_BUS names one." },
        url: { type: "string", maxLength: 2000, description: "The address people open the workspace at, which machines join through. Default: WORKSPACE_URL." },
        address: { type: "string", maxLength: 300, description: `host:port where the other machines reach this one's control listener. Default: this machine's name and port ${CONTROL_PORT}.` },
        name: { type: "string", maxLength: 120, description: "This machine's name in the roster. Default: its host name." },
        check: { type: "boolean", description: "Only check the stores and answer, changing nothing." },
      },
    },
    output: {
      type: "object", required: ["state", "checks", "next"],
      properties: {
        state: { type: "string", enum: ["checked", "scheduled", "enabled"], description: "checked: only checked; scheduled: moved when the server next starts; enabled: moved, this machine is the cluster's first." },
        checks: {
          type: "array",
          items: {
            type: "object", required: ["store", "ok", "detail"],
            properties: {
              store: { type: "string", enum: ["settings", "database", "objects", "bus", "documents"] },
              ok: { type: "boolean" }, detail: { type: "string", description: "What was found, naming no secret." },
            },
          },
        },
        next: { type: "string", description: "What to do next, for a person." },
        cluster: { type: "string", description: "The cluster's id, once moved." },
        node: { type: "string", description: "This machine's id in the roster, once moved." },
        moved: {
          type: "object", required: ["rows", "files", "bytes"], description: "What was moved, once moved.",
          properties: { rows: { type: "integer" }, files: { type: "integer" }, bytes: { type: "integer" } },
        },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

/** What `workspace.cluster.enable` checks before a one-machine installation becomes a cluster's first machine. */
export type EnableCheck = { store: "settings" | "database" | "objects" | "bus" | "documents"; ok: boolean; detail: string };
export interface EnableReport {
  state: "checked" | "scheduled" | "enabled";
  checks: EnableCheck[];
  next: string;
  cluster?: string;
  node?: string;
  moved?: { rows: number; files: number; bytes: number };
}

const nodeData = {
  type: "object", additionalProperties: false, required: ["id", "name", "roles"],
  properties: { id: { type: "string" }, name: { type: "string" }, roles: { type: "array", items: { type: "string" } } },
} as const;
const tokenData = {
  type: "object", additionalProperties: false, required: ["id", "roles"],
  properties: { id: { type: "string" }, roles: { type: "array", items: { type: "string" } } },
} as const;
export const clusterEvents: EventDefinition[] = [
  { type: "workspace.cluster.node.joined", version: 1, resource: "workspace.node", description: "A machine joined the cluster with a token and was given a certificate and the configuration of its roles.", data: nodeData },
  { type: "workspace.cluster.node.left", version: 1, resource: "workspace.node", description: "A machine left the cluster by itself, after finishing or handing back what it held.", data: nodeData },
  { type: "workspace.cluster.node.removed", version: 1, resource: "workspace.node", description: "An administrator removed a machine from the cluster: its certificate is revoked and its tasks went back to the queues.", data: nodeData },
  { type: "workspace.cluster.token.created", version: 1, resource: "workspace.token", description: "An administrator made a token for machines to join the cluster with, for the roles it names.", data: tokenData },
  { type: "workspace.cluster.token.revoked", version: 1, resource: "workspace.token", description: "An administrator revoked a join token, so no machine can join with it any more.", data: tokenData },
  {
    type: "workspace.cluster.enable.scheduled", version: 1, resource: "workspace.cluster",
    description: "An administrator asked that this one-machine installation become a cluster's first machine: the server moves to the stores named the next time it starts.",
    data: { type: "object", additionalProperties: false, required: ["stores"], properties: { stores: { type: "array", items: { type: "string" }, description: "What moves: database, objects, bus." } } },
  },
  {
    type: "workspace.cluster.enabled", version: 1, resource: "workspace.cluster",
    description: "A one-machine installation became the first machine of a cluster: its data, files and settings moved to the shared stores, and the machine is in the roster.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "node", "name"],
      properties: { id: { type: "string", description: "The cluster's id." }, node: { type: "string", description: "The machine's id." }, name: { type: "string" } },
    },
  },
];
