import { resolve } from "node:path";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { storeRoles, type ClusterRole } from "@open-workspace/core/cluster";
import { UNIVER_LICENSE as BROWSER_LICENSE } from "@open-workspace/core/license";
import { readDeploymentFile } from "./config/loader.ts";
import { readNodeFile, withNodeEnvironment, type NodeFile } from "./cluster/node-file.ts";
import { check, fromText } from "./config/values.ts";
import { chatBatchReadsSetting, chatWriterNodeSetting, chatWritersSetting, liveDedicatedSetting, liveDirectSetting, platformSettings, s3PathStyle, serviceLanHttpsSetting } from "./config/platform.ts";
import { parseTrustedProxies } from "./transport.ts";
import { UNIVER_LICENSE, UNIVER_LICENSE_KEY } from "./license.ts";

/** Decision 0056 limits an access token to one hour. An organization can shorten its mention task credentials. */
export const taskCredentialLifetime = {
  key: "identity.taskCredentialMaxSeconds", env: "WORKSPACE_IDENTITY_TASK_CREDENTIAL_MAX_SECONDS",
  version: 1, type: "integer", label: "Longest a mention task credential lasts",
  description: "Maximum seconds from exchange until expiry, within the one-hour access token life of decision 0056.",
  default: 3600, minimum: 1, maximum: 3600, scopes: ["organization"], effect: "live",
} satisfies ConfigDefinition;

/** Everything the server takes from its environment, read in one place. */
export interface Config {
  host: string;
  port: number;
  /** Where the server keeps what it stores. Each module has its own files or folder inside. */
  data: string;
  /** Local keyword ranking. A configured external cluster still takes precedence. */
  searchEngine?: "tantivy" | "database" | "replicas";
  /** Operator-provisioned loopback service. An organization can select a tier but cannot supply a host. */
  localOcr?: { port: number; region?: string };
  /** The built render page that draws file covers (`pnpm build:render`). */
  renderPage: string;
  /** Deployment-selected optional service that draws file covers. */
  coversUrl?: string;
  /** Seconds to wait for continuous edits to settle before redrawing an existing file cover in the background (DS2). */
  coversDebounceSeconds: number;
  /**
   * The built page (`pnpm build`, the `dist` folder) for the server to hand to browsers at `/`, so that one process
   * serves the whole workspace, as in the container image. Without it the server answers its API alone and the page
   * is served elsewhere: by Vite in development and in the tests, or by a web server in front.
   */
  webRoot: string | undefined;
  /**
   * The Univer license for a browser, which the server hands to the render page that draws covers and to the
   * Univer it runs without a page: VITE_UNIVER_LICENSE, or else the development license that comes with the
   * repository (platform/core/src/license.ts).
   */
  browserLicense: string;
  /**
   * The pair the server-side Univer SDKs verify: UNIVER_LICENSE and UNIVER_LICENSE_KEY, set together, or else
   * the development pair that comes with the repository (platform/server-core/src/license.ts), and `development` says
   * which of the two it is. The pair never leaves the server.
   */
  serverLicense: { license: string; licenseKey: string; development: boolean };
  /** How people sign in: `local` for a workspace of one's own, `oidc` for accounts a company's provider signs in, `accounts` for accounts the workspace keeps (platform/server-core/src/identity.ts). */
  auth: string;
  /**
   * The address people open the workspace at, such as https://workspace.example.com. A way of signing in sends
   * the browser away and back to it, and a session counts only for requests from pages at this address.
   */
  url: string | undefined;
  /**
   * The OpenID Connect provider people sign in with when `auth` is `oidc`. `name` is what the sign-in page
   * calls it. With `domains`, only people with a verified address at one of them are let in. The secret
   * stays on the server.
   */
  oidc: { issuer: string | undefined; clientId: string | undefined; clientSecret: string | undefined; name: string | undefined; domains: string[] };
  /**
   * The modules this deployment loads, by id, or `undefined` for all that the server has. WORKSPACE_MODULES
   * lists them; `none` loads none, which leaves the host: who is asking, the catalog and the server's status.
   */
  modules: string[] | undefined;
  /**
   * Which database holds the workspace's data: `sqlite`, the default, in the data directory, or `postgres`, the
   * one `databaseUrl` names (decision 0004). The Univer Server SDK keeps its records in the same one.
   */
  database: string;
  /** The address of the PostgreSQL database, from WORKSPACE_DATABASE_URL. It may hold a password: never printed. */
  databaseUrl: string | undefined;
  /**
   * A read replica of that PostgreSQL, from WORKSPACE_DATABASE_REPLICA_URL, for the reads repositories name as ones
   * that may be a little late (N6). It may hold a password: never printed.
   */
  databaseReplicaUrl: string | undefined;
  /** The connections to PostgreSQL this process keeps at most, from WORKSPACE_DATABASE_POOL; 10 by default. */
  databasePool: number;
  /**
   * How long, in milliseconds, a call waits for PostgreSQL's primary while it fails over before it is refused as one
   * to try again, from WORKSPACE_DATABASE_FAILOVER_WAIT in seconds: 60 by default, about what a managed database's
   * failover takes (Cloud SQL's "About high availability").
   */
  databaseFailoverWait: number;
  /**
   * Where the bytes of files are kept (N1, connectors/storage): `local`, the default, in the data directory, or `s3`,
   * an S3-compatible object store, which several machines share. The Univer Server SDK keeps the files it converts
   * and, on PostgreSQL, the blocks of sheets in the same store.
   */
  storage: StorageSettings;
  /**
   * The bus between a cluster's machines (N3, decision 0017): `memory`, the default, keeps it in this process, which is
   * all one machine needs; `redis` speaks the Redis protocol to the Valkey every machine shares, standalone or in
   * cluster mode, at the addresses WORKSPACE_BUS gives. They may hold a password: never printed.
   */
  bus: BusSettings;
  /** Optional path to the trusted Rust subscription index built for WebAssembly. */
  liveRouter?: string;
  /** Enable recipient channels after the whole installation understands them. */
  liveDirect?: boolean;
  /** Keep the live endpoint off API processes, including during a live pool outage. */
  liveDedicated?: boolean;
  /** Preferred API processes for buffered conversation writes. Omit for rotation. */
  chatWriters?: number;
  /** Optional roster node to prefer when choosing the write processes. */
  chatWriterNode?: string;
  /** Opt in to PostgreSQL read mark batching. */
  chatBatchReads?: boolean;
  /** The key secrets are sealed with, from WORKSPACE_SECRET_KEY; without it the server keeps one in `data` (config/secrets.ts). */
  secretKey: string | undefined;
  /** A JSON file of settings by key, from WORKSPACE_CONFIG_FILE, which the environment overrides (config/loader.ts). */
  configFile: string | undefined;
  /** The deployment file read at startup, shared with the configuration service. */
  deploymentFile: Record<string, unknown> | undefined;
  /**
   * The deployment's WORKSPACE_ variables as they were, for the configuration loader, which reads the modules'
   * settings from them and reports those nothing reads (config/loader.ts). Modules read their settings through
   * the configuration service, never from here.
   */
  variables: Readonly<Record<string, string>>;
  /** Adds what the end-to-end tests need, such as emptying the workspace between cases. Never set otherwise. */
  testing: boolean;
  /**
   * Whether this process runs the worker that delivers events and runs tasks (decision 0021): `embedded`, the
   * default, beside the API; `off`, the API alone, for a deployment that runs the worker apart; `only`, the worker
   * alone, without listening for requests. Several processes share the queues.
   */
  worker: "embedded" | "off" | "only";
  /** How often the worker looks for work when nothing told it of any, in milliseconds. */
  workerInterval: number;
  /**
   * The roles this process runs (N5; docs/design/cluster.md, section 3), from WORKSPACE_ROLES, which
   * `ows start --roles api,collab` sets: `api`, `collab` and `worker` in any mix, or `gateway`, `live` or `search` alone. Without
   * it, the roles the machine joined for, or all three on a machine of its own, less what WORKSPACE_WORKER leaves out.
   * `worker` follows from it.
   */
  roles: ProcessRole[];
  /**
   * How long, in milliseconds, a process that is asked to stop lets what it is doing finish before it gives back what
   * is left, from WORKSPACE_DRAIN_SECONDS: 30 by default, the grace Kubernetes gives a pod that is stopped.
   */
  drainMs: number;
  /** The certificate and key, PEM files, the gateway serves TLS with; none serves plain HTTP behind something that does. */
  gatewayTls?: { certificate: string; key: string };
  /** Reverse proxy IPs or CIDR ranges whose X-Forwarded-Proto header this server trusts (WORKSPACE_TRUSTED_PROXIES). */
  trustedProxies?: string[];
  /** Keep outbound proxy credentials out of serialized configuration and diagnostics. */
  modelNetwork?: () => { profiles?: string; httpsProxy?: string; noProxy?: string };
  /**
   * Who this machine is in its cluster, when `ows init` or `join` made it a member (N2): its node file in
   * the data directory, whose settings were read beneath the environment's. Absent on a machine that runs alone.
   */
  node?: NodeFile;
  /**
   * Where the journal of revocations is written, outside the machine (ENT-042, decision 0045): a directory on another
   * volume, `syslog://host:514` or `syslog+tcp://host:601`, or `s3://bucket/prefix` in the object store the S3 settings
   * reach. None writes no journal: a restore then cannot apply again what was taken away after its backup.
   */
  journal?: JournalSettings;
  /**
   * Optional mail archive or backup directory included in online backups and restored alongside the workspace
   * data (BP44; BKP-001, BKP-002), from WORKSPACE_MAIL_BACKUP_DIR.
   */
  mailBackupDir?: string;
  /**
   * Native Rust mail service settings (`open-workspace-mail`, decision 0105), read from WORKSPACE_MAIL_*.
   */
  nativeMail: NativeMailSettings;
  /**
   * Optional allowlist of directories permitted for organization/department SQLite data-sync connections (BP52),
   * from WORKSPACE_DATA_SYNC_SQLITE_DIR (comma-separated absolute paths). When unset, local SQLite connections still
   * require deployment private-network access and always block WORKSPACE_DATA.
   */
  dataSyncSqliteDirs?: string[];
  /**
   * The server's log (N7): `text` lines for a person, the default, or `json`, one object a line for a collector, from
   * WORKSPACE_LOG; and the least level written, from WORKSPACE_LOG_LEVEL: `info` by default.
   */
  log: LogSettings;
  /**
   * Where this process answers Prometheus (N7), from WORKSPACE_METRICS, `host:port` of a listener of its own that only
   * serves `/metrics`; none by default. With WORKSPACE_METRICS_TOKEN, a scrape brings that token as a bearer.
   */
  metrics?: MetricsSettings;
  /**
   * Optional webhook or issue-tracker endpoint to mirror submitted product feedback (BP82; RD.3),
   * from WORKSPACE_FEEDBACK_ISSUE_URL. Always persisted locally in `product_feedback_issues` even when unset.
   */
  feedbackIssueUrl?: string;
  /** Optional Bearer token for WORKSPACE_FEEDBACK_ISSUE_URL, from WORKSPACE_FEEDBACK_ISSUE_TOKEN. Never printed. */
  feedbackIssueToken?: string;
}

export interface LogSettings { format: "text" | "json"; level: "error" | "warn" | "info" | "debug" }
export interface MetricsSettings { host: string; port: number; token?: string }

export interface NativeMailSettings {
  /** Self-hosted mail backend (`native` via `open-workspace-mail`, decision 0105). */
  engine: "native";
  /** Whether WORKSPACE_MAIL_ENGINE was explicitly set in the deployment environment. */
  engineExplicit: boolean;
  /** Internal endpoint where API reaches `open-workspace-mail` (UDS path or URL), from WORKSPACE_MAIL_ENDPOINT. */
  endpoint?: string;
  /** Shared bearer secret for internal API <-> open-workspace-mail calls, from WORKSPACE_MAIL_INTERNAL_SECRET. Never printed. */
  internalSecret?: string;
  /** Internal API gateway URL where `open-workspace-mail` calls back into the workspace API, from WORKSPACE_MAIL_GATEWAY_URL. */
  gatewayUrl?: string;
  /** Inbound SMTP bind address (e.g. `0.0.0.0:25`), from WORKSPACE_MAIL_SMTP_BIND. */
  smtpBind?: string;
  /** Client SMTP submission bind addresses (e.g. `0.0.0.0:587,0.0.0.0:465`), from WORKSPACE_MAIL_SUBMISSION_BIND. */
  submissionBind?: string;
  /** Client IMAPS bind address (e.g. `0.0.0.0:993`), from WORKSPACE_MAIL_IMAP_BIND. */
  imapBind?: string;
  /** Whether L4 load balancers send PROXY Protocol v2 headers, from WORKSPACE_MAIL_PROXY_PROTOCOL. */
  proxyProtocol: boolean;
  /** Optional TLS certificate and key paths for SMTP/IMAP listeners, from WORKSPACE_MAIL_TLS_CERT / _KEY. */
  tlsCert?: string;
  tlsKey?: string;
  /** Optional Rspamd HTTP URL (Apache-2.0 companion), from WORKSPACE_MAIL_RSPAMD_URL. */
  rspamdUrl?: string;
  /** Behavior when Rspamd is unreachable: `open` (default) or `closed` (temporary 451), from WORKSPACE_MAIL_RSPAMD_FAIL_MODE. */
  rspamdFailMode: "open" | "closed";
  /** Optional external ClamAV daemon address, from WORKSPACE_MAIL_CLAMAV_ADDR. */
  clamavAddr?: string;
  /** Test-only loopback SMTP peer override (honoured only when WORKSPACE_TESTING=1), from WORKSPACE_MAIL_TEST_PEER_ADDR. */
  testPeerAddr?: string;
}

/** WORKSPACE_MAIL_* native Rust mail engine settings (decision 0105). */
export function nativeMailOf(env: NodeJS.ProcessEnv): NativeMailSettings {
  const rawEngine = env.WORKSPACE_MAIL_ENGINE?.trim().toLowerCase();
  const engineExplicit = Boolean(rawEngine);
  const engine = rawEngine || "native";
  if (engine !== "native") {
    throw new Error(`WORKSPACE_MAIL_ENGINE=${engine} is unsupported; only "native" (open-workspace-mail) is supported.`);
  }
  const failMode = env.WORKSPACE_MAIL_RSPAMD_FAIL_MODE?.trim().toLowerCase() || "open";
  if (failMode !== "open" && failMode !== "closed") {
    throw new Error(`WORKSPACE_MAIL_RSPAMD_FAIL_MODE=${failMode} is not one of open and closed.`);
  }
  const testing = env.WORKSPACE_TESTING === "1";
  return {
    engine,
    engineExplicit,
    ...(env.WORKSPACE_MAIL_ENDPOINT?.trim() ? { endpoint: env.WORKSPACE_MAIL_ENDPOINT.trim() } : {}),
    ...(env.WORKSPACE_MAIL_INTERNAL_SECRET?.trim() ? { internalSecret: env.WORKSPACE_MAIL_INTERNAL_SECRET.trim() } : {}),
    ...(env.WORKSPACE_MAIL_GATEWAY_URL?.trim() ? { gatewayUrl: env.WORKSPACE_MAIL_GATEWAY_URL.trim() } : {}),
    ...(env.WORKSPACE_MAIL_SMTP_BIND?.trim() ? { smtpBind: env.WORKSPACE_MAIL_SMTP_BIND.trim() } : {}),
    ...(env.WORKSPACE_MAIL_SUBMISSION_BIND?.trim() ? { submissionBind: env.WORKSPACE_MAIL_SUBMISSION_BIND.trim() } : {}),
    ...(env.WORKSPACE_MAIL_IMAP_BIND?.trim() ? { imapBind: env.WORKSPACE_MAIL_IMAP_BIND.trim() } : {}),
    proxyProtocol: /^(1|true)$/i.test(env.WORKSPACE_MAIL_PROXY_PROTOCOL?.trim() ?? ""),
    ...(env.WORKSPACE_MAIL_TLS_CERT?.trim() ? { tlsCert: resolve(env.WORKSPACE_MAIL_TLS_CERT.trim()) } : {}),
    ...(env.WORKSPACE_MAIL_TLS_KEY?.trim() ? { tlsKey: resolve(env.WORKSPACE_MAIL_TLS_KEY.trim()) } : {}),
    ...(env.WORKSPACE_MAIL_RSPAMD_URL?.trim() ? { rspamdUrl: env.WORKSPACE_MAIL_RSPAMD_URL.trim() } : {}),
    rspamdFailMode: failMode,
    ...(env.WORKSPACE_MAIL_CLAMAV_ADDR?.trim() ? { clamavAddr: env.WORKSPACE_MAIL_CLAMAV_ADDR.trim() } : {}),
    ...(testing && env.WORKSPACE_MAIL_TEST_PEER_ADDR?.trim() ? { testPeerAddr: env.WORKSPACE_MAIL_TEST_PEER_ADDR.trim() } : {}),
  };
}

/** WORKSPACE_LOG and WORKSPACE_LOG_LEVEL, read. */
export function logOf(format: string | undefined, level: string | undefined): LogSettings {
  const chosen = { format: format?.trim() || "text", level: level?.trim() || "info" };
  if (chosen.format !== "text" && chosen.format !== "json") throw new Error(`WORKSPACE_LOG=${chosen.format} is not one of text and json.`);
  if (!["error", "warn", "info", "debug"].includes(chosen.level)) throw new Error(`WORKSPACE_LOG_LEVEL=${chosen.level} is not one of error, warn, info and debug.`);
  return chosen as LogSettings;
}

/**
 * WORKSPACE_METRICS, read: off when unset or `off`, else `host:port` (`[::1]:9464` for IPv6), or a port alone for
 * 127.0.0.1. The token is a secret: never printed.
 */
export function metricsOf(value: string | undefined, token: string | undefined): MetricsSettings | undefined {
  const given = value?.trim();
  if (!given || given === "off") return undefined;
  const found = /^(?:(\[[^\]]+\]|[^\s:\[\]]+):)?(\d{1,5})$/.exec(given);
  const port = Number(found?.[2]);
  if (!found || port > 65535) throw new Error(`WORKSPACE_METRICS=${given} is not host:port, such as 127.0.0.1:9464, nor off.`);
  const host = (found[1] ?? "127.0.0.1").replace(/^\[|\]$/g, "");
  return { host, port, ...(token?.trim() ? { token: token.trim() } : {}) };
}

export type JournalSettings = { kind: "directory"; path: string } | { kind: "syslog"; address: string } | { kind: "s3"; bucket: string; prefix: string | undefined };

/** WORKSPACE_JOURNAL, read: a directory, a syslog address or a bucket. */
export function journalOf(value: string | undefined): JournalSettings | undefined {
  const given = value?.trim();
  if (!given) return undefined;
  if (/^syslog(\+tcp)?:\/\//.test(given)) {
    const url = URL.parse(given);
    if (!url?.hostname || url.username || url.password || (url.pathname && url.pathname !== "/") || url.search) {
      throw new Error("WORKSPACE_JOURNAL=syslog://host:port takes a host and a port, and nothing else.");
    }
    return { kind: "syslog", address: given };
  }
  if (given.startsWith("s3://")) {
    const [bucket, ...rest] = given.slice("s3://".length).split("/");
    if (!bucket) throw new Error("WORKSPACE_JOURNAL=s3://bucket/prefix names the bucket the journal goes in.");
    return { kind: "s3", bucket, prefix: rest.join("/").replace(/^\/+|\/+$/g, "") || undefined };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given) && !given.startsWith("file://")) throw new Error(`WORKSPACE_JOURNAL=${given} is not a directory, a syslog address or an s3:// bucket.`);
  return { kind: "directory", path: resolve(given.startsWith("file://") ? new URL(given).pathname : given) };
}

/** An S3-compatible object store. The secret key is never printed. */
export type BusSettings = { kind: "memory" } | { kind: "redis"; urls: string[] };

/**
 * WORKSPACE_BUS, read: `memory`, or one or more `redis://` or `rediss://` addresses separated by commas, several when
 * they are nodes of one Valkey cluster that the first to answer describes. The value is never repeated in a message,
 * since an address may hold a password.
 */
export function busOf(value: string | undefined): BusSettings {
  const given = value?.trim();
  if (!given || given === "memory") return { kind: "memory" };
  const urls = given.split(",").map((url) => url.trim()).filter(Boolean);
  for (const url of urls) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("WORKSPACE_BUS is neither memory nor a list of redis:// or rediss:// addresses separated by commas."); }
    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:" || !parsed.hostname) {
      throw new Error("WORKSPACE_BUS takes memory, or redis:// or rediss:// addresses with a host, separated by commas, such as redis://valkey:6379.");
    }
  }
  return { kind: "redis", urls };
}

export interface S3Settings {
  /** The store's address, such as http://seaweedfs:8333; none for Amazon S3 itself. */
  endpoint: string | undefined;
  region: string;
  bucket: string;
  /** Put in front of every key, without a slash at either end; none keeps the keys at the top of the bucket. */
  prefix: string | undefined;
  /** Addresses the bucket in the path, as most stores of one's own need, rather than in the host name. */
  pathStyle: boolean;
  /** The key pair; without it the client finds one where AWS's tools look: the environment, a profile, the machine's role. */
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
}
export type StorageSettings = { kind: "local" } | { kind: "s3"; s3: S3Settings };

function storageOf(variables: NodeJS.ProcessEnv, file: Config["deploymentFile"]): StorageSettings {
  const env = { ...variables };
  for (const setting of platformSettings) {
    if (!setting.env || !(setting.key === "workspace.storage" || setting.key.startsWith("workspace.s3."))) continue;
    const fromFile = file?.[setting.key];
    if (fromFile !== undefined && !env[setting.env]?.trim()) env[setting.env] = String(check(setting, fromFile));
  }
  const kind = env.WORKSPACE_STORAGE?.trim() || "local";
  if (kind === "local") return { kind };
  if (kind !== "s3") throw new Error(`WORKSPACE_STORAGE=${kind} is not one of local and s3.`);
  const bucket = env.WORKSPACE_S3_BUCKET?.trim();
  if (!bucket) throw new Error("WORKSPACE_STORAGE=s3 needs WORKSPACE_S3_BUCKET, the bucket the bytes go in.");
  const endpoint = env.WORKSPACE_S3_ENDPOINT?.trim() || undefined;
  if (endpoint) {
    const url = URL.parse(endpoint);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("WORKSPACE_S3_ENDPOINT must be an HTTP or HTTPS address without credentials, a query or a fragment.");
    }
  }
  const accessKeyId = env.WORKSPACE_S3_ACCESS_KEY_ID?.trim() || undefined;
  const secretAccessKey = env.WORKSPACE_S3_SECRET_ACCESS_KEY?.trim() || undefined;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new Error("WORKSPACE_S3_ACCESS_KEY_ID and WORKSPACE_S3_SECRET_ACCESS_KEY are a pair: set both, or neither.");
  const pathStyle = fromText(s3PathStyle, env.WORKSPACE_S3_FORCE_PATH_STYLE ?? "");
  return {
    kind,
    s3: {
      endpoint, region: env.WORKSPACE_S3_REGION?.trim() || "us-east-1", bucket,
      prefix: env.WORKSPACE_S3_PREFIX?.trim().replace(/^\/+|\/+$/g, "") || undefined,
      // A store of one's own at an address of its own is addressed by path unless told otherwise.
      pathStyle: typeof pathStyle === "boolean" ? pathStyle : Boolean(endpoint),
      accessKeyId, secretAccessKey,
    },
  };
}

function modulesOf(value: string | undefined) {
  const listed = value?.trim();
  if (!listed) return undefined;
  if (listed === "none") return [];
  return listed.split(",").map((id) => id.trim()).filter(Boolean);
}

function workerOf(value: string | undefined): Config["worker"] {
  const chosen = value?.trim() || "embedded";
  if (chosen === "embedded" || chosen === "off" || chosen === "only") return chosen;
  throw new Error(`WORKSPACE_WORKER=${chosen} is not one of embedded, off and only.`);
}

/** What one process of the workspace server can run: the roles that share the stores, or the way in. */
export const processRoles = ["api", "collab", "worker", "gateway", "search", "live"] as const;
export type ProcessRole = (typeof processRoles)[number];
const workerRoles: Record<Config["worker"], ProcessRole[]> = { embedded: ["api", "collab", "worker"], off: ["api", "collab"], only: ["worker"] };

/**
 * The roles of this process. A machine that joined runs only roles it joined for; the gateway runs alone, since it
 * holds none of the stores the others need. WORKSPACE_WORKER, the older way to run the worker apart, still works, and
 * is refused only where it says the opposite of WORKSPACE_ROLES.
 */
function rolesOf(listed: string | undefined, worker: string | undefined, joined: readonly ClusterRole[] | undefined): ProcessRole[] {
  const named = (listed ?? "").split(",").map((role) => role.trim()).filter(Boolean);
  const wrong = named.filter((role) => !(processRoles as readonly string[]).includes(role));
  if (wrong.length) throw new Error(`WORKSPACE_ROLES names ${wrong.join(", ")}: a process of the workspace server runs ${processRoles.join(", ")}.`);
  const machine = joined?.filter((role): role is ProcessRole => (processRoles as readonly string[]).includes(role));
  let roles: ProcessRole[];
  if (named.length) {
    roles = processRoles.filter((role) => named.includes(role));
    const mode = worker?.trim();
    const implied = !roles.includes("worker") ? "off" : roles.includes("api") || roles.includes("collab") ? "embedded" : "only";
    if (mode && mode !== implied) {
      throw new Error(`WORKSPACE_WORKER=${mode} says otherwise than WORKSPACE_ROLES=${roles.join(",")}. Leave WORKSPACE_WORKER out: the roles say whether the worker runs.`);
    }
    const foreign = machine ? roles.filter((role) => !machine.includes(role)) : [];
    if (foreign.length) throw new Error(`This machine joined its cluster for ${joined!.join(", ")}, not ${foreign.join(", ")}. Join it with a token for those roles, or run the ones it has.`);
  } else {
    const wanted = workerRoles[workerOf(worker)];
    const stores = machine?.filter((role) => (storeRoles as readonly string[]).includes(role));
    // A machine that joined for an optional service only is refused by the server itself, which names the service.
    if (stores?.includes("search")) roles = ["search"];
    else if (stores?.includes("live")) roles = ["live"];
    else if (stores?.length) roles = wanted.filter((role) => stores.includes(role));
    else roles = machine?.includes("gateway") ? ["gateway"] : wanted;
    if (!roles.length) throw new Error(`This machine joined its cluster for ${joined!.join(", ")}, and WORKSPACE_WORKER=${worker?.trim()} leaves none of them to run. Name the roles with WORKSPACE_ROLES.`);
  }
  if (roles.includes("search") && (roles.length !== 1 || joined?.length !== 1)) throw new Error("Search needs a dedicated cluster member joined with --roles search.");
  if (roles.includes("live") && roles.length !== 1) throw new Error("Run the live role in a dedicated process with --roles live.");
  if (roles.includes("gateway") && roles.length > 1) throw new Error("The gateway runs in a process of its own: start it with --roles gateway (WORKSPACE_ROLES=gateway), and the other roles in others.");
  return roles;
}

function gatewayTlsOf(certificate: string | undefined, key: string | undefined): Config["gatewayTls"] {
  const files = { certificate: certificate?.trim(), key: key?.trim() };
  if (!files.certificate && !files.key) return undefined;
  if (!files.certificate || !files.key) throw new Error("WORKSPACE_GATEWAY_TLS_CERT and WORKSPACE_GATEWAY_TLS_KEY are a pair: set both, or neither for plain HTTP.");
  return { certificate: resolve(files.certificate), key: resolve(files.key) };
}

function trustedProxiesOf(value: string | undefined, file: Config["deploymentFile"]): string[] {
  const raw = value !== undefined
    ? value.split(",").map((entry) => entry.trim()).filter(Boolean)
    : Array.isArray(file?.["workspace.trustedProxies"])
      ? file["workspace.trustedProxies"].map((entry) => String(entry).trim()).filter(Boolean)
      : [];
  parseTrustedProxies(raw);
  return raw;
}

/** A deployment's own pair replaces the development pair as a whole: half a pair is a mistake, not a choice. */
function serverLicense(env: NodeJS.ProcessEnv): Config["serverLicense"] {
  const license = env.UNIVER_LICENSE?.trim();
  const licenseKey = env.UNIVER_LICENSE_KEY?.trim();
  if (!license && !licenseKey) return { license: UNIVER_LICENSE, licenseKey: UNIVER_LICENSE_KEY, development: true };
  if (!license || !licenseKey) throw new Error("UNIVER_LICENSE and UNIVER_LICENSE_KEY are a pair: set both, or neither to use the development license.");
  return { license, licenseKey, development: false };
}

/** The roles of this process and, from them, whether it runs the worker beside the others, alone, or not at all. */
function processOf(env: NodeJS.ProcessEnv, node: NodeFile | undefined): Pick<Config, "roles" | "worker"> {
  const roles = rolesOf(env.WORKSPACE_ROLES, env.WORKSPACE_WORKER, node?.roles);
  const others = roles.includes("api") || roles.includes("collab");
  return { roles, worker: !roles.includes("worker") ? "off" : others ? "embedded" : "only" };
}

/** A native service's persistent equivalent of the installed foreground command's --lan-https option. */
export function serviceLanHttps(env: NodeJS.ProcessEnv = process.env, file?: Config["deploymentFile"]): boolean {
  const configured = file?.[serviceLanHttpsSetting.key];
  const fromFile = configured === undefined ? serviceLanHttpsSetting.default : check(serviceLanHttpsSetting, configured);
  const fromEnv = fromText(serviceLanHttpsSetting, env.WORKSPACE_SERVICE_LAN_HTTPS ?? "");
  return (fromEnv ?? fromFile) === true;
}

function localOcr(env: NodeJS.ProcessEnv): Config["localOcr"] {
  const value = env.WORKSPACE_OCR_PORT?.trim();
  if (!value) return undefined;
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) throw new Error("WORKSPACE_OCR_PORT must be a port from 1 to 65535.");
  return { port: Number(value), region: env.WORKSPACE_OCR_REGION?.trim() || undefined };
}

/** The first member may take some of its settings from the deployment file or the
 * environment. Record only the effective locations, without copying credentials. */
export function storeLocations({ bus, storage }: Pick<Config, "bus" | "storage">): NonNullable<NodeFile["locations"]> {
  const redis = bus.kind === "redis" ? bus.urls.map(value => {
    const url = new URL(value);
    return url.protocol + "//" + url.host + url.pathname;
  }).sort() : [];
  if (storage.kind !== "s3") return { redis };
  const { bucket, region, endpoint, prefix } = storage.s3;
  return { redis, s3: { bucket, region, endpoint, prefix } };
}

function verifyMemberStores(node: NodeFile, bus: BusSettings, storage: StorageSettings) {
  const saved = node.environment;
  // A join receives complete settings. An older first member stored only the CLI
  // overrides. For those members check only the fields actually recorded.
  const previous = node.locations ?? storeLocations({
    bus: busOf(saved.WORKSPACE_BUS), storage: storageOf(saved, undefined),
  });
  const current = storeLocations({ bus, storage });
  if (previous.redis.length && (previous.redis.length !== current.redis.length || previous.redis.some((address, i) => address !== current.redis[i]))) {
    throw new Error("This member must use the Redis endpoints saved at join. Change the shared bus across the cluster before rejoining.");
  }
  if (!previous.s3) return;
  const complete = node.locations || node.control.length;
  if (!current.s3 || previous.s3.bucket !== current.s3.bucket
    || ((complete || saved.WORKSPACE_S3_PREFIX) && previous.s3.prefix !== current.s3.prefix)
    || ((complete || saved.WORKSPACE_S3_REGION) && previous.s3.region !== current.s3.region)
    || ((complete || saved.WORKSPACE_S3_ENDPOINT) && previous.s3.endpoint !== current.s3.endpoint)) {
    throw new Error("This member must use the S3 location saved at join. Move the shared store across the cluster before rejoining.");
  }
}

export function readConfig(given: NodeJS.ProcessEnv = process.env): Config {
  // A machine that joined a cluster was given its settings then; what the environment sets still wins.
  const node = readNodeFile(resolve(given.WORKSPACE_DATA ?? ".data"));
  const env = withNodeEnvironment(node, given);
  const configFile = env.WORKSPACE_CONFIG_FILE?.trim() ? resolve(env.WORKSPACE_CONFIG_FILE.trim()) : undefined;
  const deploymentFile = readDeploymentFile(configFile);
  const routing = (setting: typeof chatWritersSetting, raw: string | undefined) => {
    const configured = deploymentFile?.[setting.key];
    const value = configured === undefined ? setting.default : check(setting, configured);
    return fromText(setting, raw ?? "") ?? value;
  };
  const chatWriterNode = (routing(chatWriterNodeSetting, env.WORKSPACE_CHAT_WRITER_NODE) as string | undefined)?.trim() || undefined;
  const chatWriters = routing(chatWritersSetting, env.WORKSPACE_CHAT_WRITERS) as number | undefined;
  const storage = storageOf(env, deploymentFile);
  const bus = busOf(env.WORKSPACE_BUS);
  if (node) verifyMemberStores(node, bus, storage);
  const metrics = metricsOf(env.WORKSPACE_METRICS, env.WORKSPACE_METRICS_TOKEN);
  const server = serverLicense(env);
  const searchEngine = env.WORKSPACE_SEARCH_ENGINE?.trim() || "tantivy";
  if (searchEngine !== "tantivy" && searchEngine !== "database" && searchEngine !== "replicas") throw new Error("WORKSPACE_SEARCH_ENGINE must be tantivy, database or replicas.");
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 3010),
    data: resolve(env.WORKSPACE_DATA ?? ".data"),
    searchEngine,
    localOcr: localOcr(env),
    renderPage: env.WORKSPACE_RENDER_PAGE ?? resolve(import.meta.dirname, "../../../dist-render"),
    coversUrl: env.WORKSPACE_COVERS_URL?.trim() || (typeof deploymentFile?.["workspace.coversUrl"] === "string" ? deploymentFile["workspace.coversUrl"].trim() : undefined),
    coversDebounceSeconds: (() => {
      const raw = env.WORKSPACE_COVERS_DEBOUNCE_SECONDS ?? deploymentFile?.["workspace.coversDebounceSeconds"];
      const parsed = raw !== undefined && String(raw).trim() !== "" ? Number(raw) : 30;
      return Number.isFinite(parsed) ? Math.max(0, Math.min(300, Math.trunc(parsed))) : 30;
    })(),
    webRoot: env.WORKSPACE_WEB_ROOT?.trim() ? resolve(env.WORKSPACE_WEB_ROOT.trim()) : undefined,
    browserLicense: env.VITE_UNIVER_LICENSE?.trim() || (!server.development ? server.license : BROWSER_LICENSE),
    auth: env.WORKSPACE_AUTH?.trim() || "local",
    url: env.WORKSPACE_URL?.trim() || undefined,
    oidc: {
      issuer: env.WORKSPACE_OIDC_ISSUER?.trim() || undefined,
      clientId: env.WORKSPACE_OIDC_CLIENT_ID?.trim() || undefined,
      clientSecret: env.WORKSPACE_OIDC_CLIENT_SECRET?.trim() || undefined,
      name: env.WORKSPACE_OIDC_NAME?.trim() || undefined,
      domains: (env.WORKSPACE_OIDC_DOMAINS ?? "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean),
    },
    modules: modulesOf(env.WORKSPACE_MODULES),
    database: env.WORKSPACE_DATABASE?.trim() || "sqlite",
    databaseUrl: env.WORKSPACE_DATABASE_URL?.trim() || undefined,
    databaseReplicaUrl: env.WORKSPACE_DATABASE_REPLICA_URL?.trim() || undefined,
    databasePool: Math.max(2, Number(env.WORKSPACE_DATABASE_POOL?.trim() || 10) || 10),
    databaseFailoverWait: Math.max(0, Number(env.WORKSPACE_DATABASE_FAILOVER_WAIT?.trim() || 60) || 0) * 1000,
    storage, bus,
    liveRouter: env.WORKSPACE_LIVE_ROUTER?.trim() || undefined,
    liveDedicated: routing(liveDedicatedSetting, env.WORKSPACE_LIVE_DEDICATED) === true,
    liveDirect: routing(liveDirectSetting, env.WORKSPACE_LIVE_DIRECT) === true,
    chatBatchReads: routing(chatBatchReadsSetting, env.WORKSPACE_CHAT_BATCH_READS) === true,
    chatWriterNode,
    chatWriters: chatWriters ?? (chatWriterNode ? 1 : undefined),
    secretKey: env.WORKSPACE_SECRET_KEY?.trim() || undefined,
    configFile, deploymentFile,
    variables: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[0].startsWith("WORKSPACE_") && entry[1] !== undefined)),
    testing: env.WORKSPACE_TESTING === "1",
    ...processOf(env, node),
    workerInterval: Number(env.WORKSPACE_WORKER_INTERVAL?.trim() || 1000),
    drainMs: Math.max(0, Number(env.WORKSPACE_DRAIN_SECONDS?.trim() || 30) || 0) * 1000,
    gatewayTls: gatewayTlsOf(env.WORKSPACE_GATEWAY_TLS_CERT, env.WORKSPACE_GATEWAY_TLS_KEY),
    modelNetwork: () => ({
      profiles: env.WORKSPACE_MODEL_PROXIES,
      httpsProxy: env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY,
      noProxy: env.no_proxy ?? env.NO_PROXY,
    }),
    trustedProxies: trustedProxiesOf(env.WORKSPACE_TRUSTED_PROXIES, deploymentFile),
    journal: journalOf(env.WORKSPACE_JOURNAL),
    ...(env.WORKSPACE_MAIL_BACKUP_DIR?.trim() ? { mailBackupDir: resolve(env.WORKSPACE_MAIL_BACKUP_DIR.trim()) } : {}),
    nativeMail: nativeMailOf(env),
    ...(env.WORKSPACE_DATA_SYNC_SQLITE_DIR?.trim()
      ? { dataSyncSqliteDirs: env.WORKSPACE_DATA_SYNC_SQLITE_DIR.split(",").map((dir) => dir.trim()).filter(Boolean).map((dir) => resolve(dir)) }
      : {}),
    log: logOf(env.WORKSPACE_LOG, env.WORKSPACE_LOG_LEVEL),
    ...(metrics ? { metrics } : {}),
    ...(env.WORKSPACE_FEEDBACK_ISSUE_URL?.trim() ? { feedbackIssueUrl: env.WORKSPACE_FEEDBACK_ISSUE_URL.trim() } : {}),
    ...(env.WORKSPACE_FEEDBACK_ISSUE_TOKEN?.trim() ? { feedbackIssueToken: env.WORKSPACE_FEEDBACK_ISSUE_TOKEN.trim() } : {}),
    serverLicense: server,
    ...(node ? { node } : {}),
  };
}
