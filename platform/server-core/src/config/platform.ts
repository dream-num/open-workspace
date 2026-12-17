import { REQUEST_LIFE_DAYS, REQUEST_LIFE_SETTING } from "@open-workspace/core/request";
import { EVENT_STORAGE_DAYS, type EventStorageDays } from "@open-workspace/core/event";
import type { ConfigurationService } from "./service.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isEmbedOrigin } from "@open-workspace/core/embedding";
import { translateSettings, type ConfigDefinition, type ServiceDisplay } from "@open-workspace/core/configuration";
import { brandSettings } from "./brand.ts";
import { interfaceSettings } from "./interface.ts";
import settingsZhCN, { workspaceDisplayZhCN } from "./settings.zh-CN.ts";
import type { ServerConfigDefinition } from "./values.ts";

/** The platform's own settings group display name and translations. */
export const workspaceDisplay: ServiceDisplay = { name: "Server", translations: { "zh-CN": workspaceDisplayZhCN } };

/*
 * The deployment's own settings: how the server starts, what it stores and where, and how people sign in. They are
 * read once, when the server starts (config.ts), and none can be changed in Admin, which shows them as they are.
 * A test checks that every variable config.ts reads is here, so the report of unknown variables stays true.
 */
const deployment = (key: string, env: string, type: ConfigDefinition["type"], label: string, description: string, more: Partial<ConfigDefinition> = {}): ConfigDefinition =>
  ({ key: `workspace.${key}`, env, type, label, description, version: 1, scopes: [], effect: "restart", ...more });

export const chatBatchReadsSetting = deployment("chatBatchReads", "WORKSPACE_CHAT_BATCH_READS", "boolean", "Batch Chat read marks", "Experimentally group independent read marks in a shared PostgreSQL transaction.", { default: false });
export const chatWritersSetting = deployment("chatWriters", "WORKSPACE_CHAT_WRITERS", "integer", "Chat write processes", "Number of APIs to handle conversation writes by consistent hashing. Defaults to one with a preferred node and ordinary rotation otherwise.", { minimum: 1 });
export const chatWriterNodeSetting = deployment("chatWriterNode", "WORKSPACE_CHAT_WRITER_NODE", "string", "Preferred Chat write node", "Cluster node ID to prefer for conversation writes. The gateway falls back to other ready APIs when unavailable.");
export const liveDedicatedSetting = deployment("liveDedicated", "WORKSPACE_LIVE_DEDICATED", "boolean", "Dedicated live processes", "Require dedicated live processes for WebSockets. Do not fall back to API processes.", { default: false });
export const liveDirectSetting = deployment("liveDirect", "WORKSPACE_LIVE_DIRECT", "boolean", "Direct live delivery", "Route private events and message pairs to recipient channels. Enable only after all cluster processes have been upgraded.", { default: false });
export const s3PathStyle = deployment("s3.pathStyle", "WORKSPACE_S3_FORCE_PATH_STYLE", "boolean", "Bucket in the path", "Addresses the bucket in the path rather than the host name. On by default when an address is given.");

export const serviceLanHttpsSetting = deployment("service.lanHttps", "WORKSPACE_SERVICE_LAN_HTTPS", "boolean", "Local network HTTPS", "Start the installed system service with its enrolled private IPv4 HTTPS listener.", { default: false });

export const platformSettings: ConfigDefinition[] = translateSettings([
  deployment("data", "WORKSPACE_DATA", "string", "Data directory", "Where the server keeps uploaded bytes, converted files and, with SQLite, its databases.", { default: ".data" }),
  deployment("database", "WORKSPACE_DATABASE", "enum", "Database", "Which database holds the workspace's data.", { options: ["sqlite", "postgres"], default: "sqlite" }),
  deployment("searchEngine", "WORKSPACE_SEARCH_ENGINE", "enum", "Keyword search", "Use embedded Tantivy, search the database directly or send queries to dedicated search nodes.", { options: ["tantivy", "database", "replicas"], default: "tantivy" }),
  deployment("ocrPort", "WORKSPACE_OCR_PORT", "integer", "Local OCR port", "The optional OCR service listens on this machine's loopback address.", { minimum: 1, maximum: 65535 }),
  deployment("ocrRegion", "WORKSPACE_OCR_REGION", "string", "Local OCR region", "The region where the local service processes uploaded images and scanned pages."),
  deployment("databaseUrl", "WORKSPACE_DATABASE_URL", "secret", "PostgreSQL address", "The address of the PostgreSQL database. It holds a password."),
  deployment("databaseReplicaUrl", "WORKSPACE_DATABASE_REPLICA_URL", "secret", "PostgreSQL replica address", "A read replica of the PostgreSQL database, for reports and other reads that may be a little late. It holds a password."),
  deployment("databasePool", "WORKSPACE_DATABASE_POOL", "integer", "PostgreSQL connections", "The connections to PostgreSQL each process keeps at most.", { default: 10, minimum: 2 }),
  deployment("databaseFailoverWait", "WORKSPACE_DATABASE_FAILOVER_WAIT", "integer", "Failover wait", "How long, in seconds, a call waits for PostgreSQL's primary while it fails over before it is refused as one to try again.", { default: 60, minimum: 0 }),
  deployment("storage", "WORKSPACE_STORAGE", "enum", "Storage", "Where the bytes of files are kept: local in the data directory, s3 in an S3-compatible object store, which several machines share.", { options: ["local", "s3"], default: "local" }),
  deployment("s3.endpoint", "WORKSPACE_S3_ENDPOINT", "url", "Object store address", "The address of the S3-compatible store, such as http://seaweedfs:8333. None for Amazon S3."),
  deployment("s3.region", "WORKSPACE_S3_REGION", "string", "Object store region", "The region the bucket is in.", { default: "us-east-1" }),
  deployment("s3.bucket", "WORKSPACE_S3_BUCKET", "string", "Bucket", "The bucket the bytes of files go in. It must exist."),
  deployment("s3.prefix", "WORKSPACE_S3_PREFIX", "string", "Key prefix", "Put in front of every key the workspace writes, so that it can share a bucket."),
  s3PathStyle,
  deployment("s3.accessKeyId", "WORKSPACE_S3_ACCESS_KEY_ID", "string", "Access key id", "The id of the key pair the workspace uses with the store. Without it, the one AWS's tools would find."),
  deployment("s3.secretAccessKey", "WORKSPACE_S3_SECRET_ACCESS_KEY", "secret", "Secret access key", "The secret of that key pair."),
  deployment("bus", "WORKSPACE_BUS", "secret", "Bus", "One machine uses memory by default. For a cluster, use a shared Redis or compatible Valkey address with redis:// or rediss://. Separate cluster nodes with commas. The address may contain a password."),
  chatBatchReadsSetting,
  chatWritersSetting,
  chatWriterNodeSetting,
  liveDedicatedSetting,
  liveDirectSetting,
  deployment("liveRouter", "WORKSPACE_LIVE_ROUTER", "string", "Live subscription index", "Path to a trusted ows_live.wasm file. Leave empty to scan subscriptions in the API process."),
  deployment("secretKey", "WORKSPACE_SECRET_KEY", "secret", "Secret key", "The key secrets are sealed with, 32 bytes in base64. Without it the server keeps one in the data directory."),
  deployment("configFile", "WORKSPACE_CONFIG_FILE", "string", "Deployment file", "A JSON file of settings by key, read before the environment, which overrides it."),
  deployment("modules", "WORKSPACE_MODULES", "list", "Modules", "The modules this server loads; without it all of them, and `none` loads none."),
  deployment("auth", "WORKSPACE_AUTH", "enum", "Sign-in", "How people sign in: local for a workspace of one's own, oidc for accounts signed in by a company's provider, accounts for accounts the workspace keeps itself.", { options: ["local", "oidc", "accounts"], default: "local" }),
  deployment("url", "WORKSPACE_URL", "url", "Address", "The address people open the workspace at."),
  deployment("oidc.issuer", "WORKSPACE_OIDC_ISSUER", "url", "OpenID Connect provider", "The provider people sign in with."),
  deployment("oidc.clientId", "WORKSPACE_OIDC_CLIENT_ID", "string", "Client id", "The workspace's id with the provider."),
  deployment("oidc.clientSecret", "WORKSPACE_OIDC_CLIENT_SECRET", "secret", "Client secret", "The workspace's secret with the provider."),
  deployment("oidc.name", "WORKSPACE_OIDC_NAME", "string", "Provider name", "What the sign-in button calls the provider."),
  deployment("oidc.domains", "WORKSPACE_OIDC_DOMAINS", "list", "Allowed domains", "Only people with a verified address at one of these domains are let in."),
  deployment("coversUrl", "WORKSPACE_COVERS_URL", "url", "Cover service address", "The optional service that draws file covers from saved content, and image files for programs."),
  deployment("coversDebounceSeconds", "WORKSPACE_COVERS_DEBOUNCE_SECONDS", "integer", "Cover redraw settle seconds", "Seconds to wait for continuous edits to pause before redrawing an existing file cover in the background (0 to 300).", { default: 30, minimum: 0, maximum: 300 }),
  deployment("renderPage", "WORKSPACE_RENDER_PAGE", "string", "Render page", "The built page that draws file covers."),
  deployment("webRoot", "WORKSPACE_WEB_ROOT", "string", "Page", "The built page the server hands to browsers. Without it the server answers its API alone."),
  deployment("appleApps", "WORKSPACE_APPLE_APPS", "list", "iOS apps", "The iOS apps that open the workspace's links, each as its team id and bundle id: ABCDE12345.com.example.workspace.", { default: [] }),
  deployment("androidApps", "WORKSPACE_ANDROID_APPS", "list", "Android apps", "The Android apps that open the workspace's links, each as its package and the SHA-256 fingerprint of its signing certificate: com.example.workspace@AB:CD:….", { default: [] }),
  deployment("worker", "WORKSPACE_WORKER", "enum", "Worker", "Whether this process delivers events and runs tasks: embedded beside the API, off for the API alone, only for the worker alone. Several processes share the queues.", { options: ["embedded", "off", "only"], default: "embedded" }),
  deployment("roles", "WORKSPACE_ROLES", "list", "Roles", "What this process runs: api, collab and worker in any mix, or gateway, live or search alone. Without it, the roles the machine joined its cluster for, or all three. ows start --roles sets it."),
  deployment("drainSeconds", "WORKSPACE_DRAIN_SECONDS", "integer", "Drain time", "How long, in seconds, a process asked to stop lets requests and tasks in hand finish before it gives back the tasks left to other workers.", { default: 30, minimum: 0 }),
  serviceLanHttpsSetting,
  deployment("gateway.tlsCertificate", "WORKSPACE_GATEWAY_TLS_CERT", "string", "Gateway certificate", "The PEM file of the certificate the gateway serves TLS with. Without it and its key, plain HTTP behind something that serves TLS."),
  deployment("gateway.tlsKey", "WORKSPACE_GATEWAY_TLS_KEY", "string", "Gateway key", "The PEM file of the gateway's private key."),
  deployment("modelProxies", "WORKSPACE_MODEL_PROXIES", "secret", "Model proxy profiles", "JSON map of approved model proxy names to HTTP, HTTPS or SOCKS5 URLs. Credentials stay on the server."),
  deployment("trustedProxies", "WORKSPACE_TRUSTED_PROXIES", "list", "Trusted proxies", "IP addresses or CIDR ranges of reverse proxies whose X-Forwarded-Proto header this server trusts when checking encrypted connections, such as 127.0.0.1 or 10.0.0.0/8. Empty: forwarded headers are never trusted.", { default: [] }),
  deployment("workerInterval", "WORKSPACE_WORKER_INTERVAL", "integer", "Worker interval", "How often, in milliseconds, the worker looks for work nobody told it of.", { default: 1000, minimum: 50 }),
  deployment("journal", "WORKSPACE_JOURNAL", "string", "Journal of revocations", "Where every revocation and its audit record is also written as it happens, outside the machine: a directory on another volume, syslog://host:514, or s3://bucket/prefix. A restore applies again what it holds newer than the backup. Required for an enterprise deployment."),
  deployment("mailBackupDir", "WORKSPACE_MAIL_BACKUP_DIR", "string", "Mail archive directory", "An optional mail archive or backup directory included in online backups and restored alongside the workspace data."),
  deployment("nativeMail.engine", "WORKSPACE_MAIL_ENGINE", "enum", "Mail engine", "Self-hosted mail engine: native (`open-workspace-mail`, decision 0105).", { options: ["native"], default: "native" }),
  deployment("nativeMail.endpoint", "WORKSPACE_MAIL_ENDPOINT", "string", "Native mail endpoint", "Where the workspace reaches `open-workspace-mail` (`unix:///...`, `http://...`, or `https://...`)."),
  deployment("nativeMail.internalSecret", "WORKSPACE_MAIL_INTERNAL_SECRET", "secret", "Native mail internal secret", "Shared bearer secret between the API server and `open-workspace-mail`."),
  deployment("nativeMail.gatewayUrl", "WORKSPACE_MAIL_GATEWAY_URL", "string", "Native mail gateway callback URL", "Base URL `open-workspace-mail` calls back for `/internal/mail-gateway/v1/*`."),
  deployment("nativeMail.smtpBind", "WORKSPACE_MAIL_SMTP_BIND", "string", "Mail SMTP bind", "Listen address for inbound SMTP on `open-workspace-mail`."),
  deployment("nativeMail.submissionBind", "WORKSPACE_MAIL_SUBMISSION_BIND", "string", "Mail submission bind", "Listen address for authenticated SMTP submission on `open-workspace-mail`."),
  deployment("nativeMail.imapBind", "WORKSPACE_MAIL_IMAP_BIND", "string", "Mail IMAP bind", "Listen address for IMAP on `open-workspace-mail`."),
  deployment("nativeMail.proxyProtocol", "WORKSPACE_MAIL_PROXY_PROTOCOL", "boolean", "Mail PROXY protocol", "Whether `open-workspace-mail` expects HAProxy PROXY protocol headers on external listeners.", { default: false }),
  deployment("nativeMail.tlsCert", "WORKSPACE_MAIL_TLS_CERT", "string", "Mail TLS certificate", "Path to the PEM TLS certificate served by `open-workspace-mail` listeners."),
  deployment("nativeMail.tlsKey", "WORKSPACE_MAIL_TLS_KEY", "string", "Mail TLS key", "Path to the PEM TLS private key served by `open-workspace-mail` listeners."),
  deployment("nativeMail.rspamdUrl", "WORKSPACE_MAIL_RSPAMD_URL", "string", "Rspamd address", "Optional URL of the Rspamd sidecar used by `open-workspace-mail`."),
  deployment("nativeMail.rspamdFailMode", "WORKSPACE_MAIL_RSPAMD_FAIL_MODE", "enum", "Rspamd failure mode", "Behavior when the optional Rspamd sidecar is unreachable.", { options: ["open", "closed"], default: "open" }),
  deployment("nativeMail.clamavAddr", "WORKSPACE_MAIL_CLAMAV_ADDR", "string", "ClamAV address", "Optional TCP or socket address of the ClamAV sidecar used by `open-workspace-mail`."),
  deployment("nativeMail.testPeerAddr", "WORKSPACE_MAIL_TEST_PEER_ADDR", "string", "Mail test peer address", "Loopback-only peer override used in test mode to simulate remote delivery."),
  deployment("dataSync.sqliteDirs", "WORKSPACE_DATA_SYNC_SQLITE_DIR", "list", "SQLite data sync directories", "Optional allowlist of directories that organization and department SQLite data-sync connections may open. The workspace data directory is always refused.", { default: [] }),
  deployment("log", "WORKSPACE_LOG", "enum", "Log format", "How the server writes its log: text lines for a person, or json, one object a line with the time, the level, the message, the machine, the roles and the request id, for a collector.", { options: ["text", "json"], default: "text" }),
  deployment("logLevel", "WORKSPACE_LOG_LEVEL", "enum", "Log level", "The least important lines the log keeps: error, warn, info or debug.", { options: ["error", "warn", "info", "debug"], default: "info" }),
  deployment("metrics", "WORKSPACE_METRICS", "string", "Metrics for Prometheus", "Where this process answers Prometheus at /metrics, host:port of a listener of its own such as 127.0.0.1:9464, which the way in never reaches. Off by default."),
  deployment("metricsToken", "WORKSPACE_METRICS_TOKEN", "secret", "Metrics token", "A token Prometheus brings as a bearer to read the metrics. Without it, anyone who reaches the listener reads them."),
  deployment("feedbackIssueUrl", "WORKSPACE_FEEDBACK_ISSUE_URL", "url", "Feedback issue webhook", "Optional HTTP or HTTPS webhook endpoint that receives sanitized product feedback summaries. Submissions are always stored locally even when unset."),
  deployment("feedbackIssueToken", "WORKSPACE_FEEDBACK_ISSUE_TOKEN", "secret", "Feedback issue token", "Optional bearer token sent to WORKSPACE_FEEDBACK_ISSUE_URL when mirroring submitted product feedback. Never logged or returned to clients."),
  deployment("testing", "WORKSPACE_TESTING", "boolean", "Testing", "Adds what the end-to-end tests need. Never set otherwise.", { default: false }),
], { "zh-CN": settingsZhCN });

/**
 * What the platform lets each organization decide for itself, which its administrators change in Admin while the
 * server runs: which of the deployment's services its people have (EXT-11), whether apps over MCP may administer
 * it (ADM-06), and its brand (EXT-02, brand.ts).
 */
export const organizationSettings: ServerConfigDefinition[] = translateSettings([{
  key: "workspace.events.storageDays", env: "WORKSPACE_EVENTS_STORAGE_DAYS", version: 1, type: "enum", label: "Work activity retention",
  description: "Sets the Workbench history window and the lifetime of dispatched events. Shortening it permanently removes older events on the next cleanup. Extending it cannot restore them. Audit records and subscription replay have separate rules.",
  default: String(EVENT_STORAGE_DAYS.default), options: EVENT_STORAGE_DAYS.options.map(String),
  optionLabels: Object.fromEntries(EVENT_STORAGE_DAYS.options.map(days => [String(days), days + " days"])),
  scopes: ["organization"], effect: "live",
}, {
  key: "workspace.embedOrigins", version: 1, type: "list", label: "Embedded portal origins",
  description: "Exact HTTPS origins that may host this organization's embedded picker and editor. A local development server may use a loopback HTTP origin.",
  default: [], scopes: ["organization"], effect: "live",
  normalize(value) {
    if (!Array.isArray(value) || !value.every(isEmbedOrigin)) throw new WorkspaceError("invalid_input", "Each portal must be an exact HTTPS origin, or a loopback HTTP origin for local development.");
    return value;
  },
}, {
  key: "workspace.servicesOff", version: 1, type: "list", label: "Services turned off",
  description: "The services the organization's people do not have, by module id, such as chat. Their capabilities are refused, their apps leave the launcher and their tasks stop. The services every other one stands on cannot be turned off; Admin's overview shows which.",
  default: [], scopes: ["organization", "group"], effect: "live",
}, {
  key: "workspace.startPage", version: 1, type: "string", label: "Start page",
  description: "Where people land after signing in: an app id such as drive, chat, mail, calendar, tasks, meet or sites, or company for the company home. Unset keeps the default (company home when designated and published with sites.home.landing on, otherwise Drive).",
  scopes: ["organization", "group", "user"], effect: "live",
}, {
  key: "workspace.startPage.personal", version: 1, type: "boolean", label: "Allow members to choose their own start page",
  description: "Whether individuals can choose their own start page in Settings › General. When off, everyone follows the organization or group start page.",
  default: true, scopes: ["organization"], effect: "live",
}, {
  key: "workspace.mcpAdministration", version: 1, type: "boolean", label: "Administration over MCP",
  description: "Whether apps given administration over MCP may administer the organization: change its settings, its members and what apps may do. Off, administrative capabilities are not offered to MCP clients at all.",
  default: false, scopes: ["organization"], effect: "live",
}, {
  key: REQUEST_LIFE_SETTING, version: 1, type: "integer", label: "Life of a request",
  description: "How many days a request for a grant, a confirmation, access or an exception waits for its deciders before it passes to the next ones or lapses. It is the request's own, independent of how long what it asks for would last (AGP-032).",
  default: REQUEST_LIFE_DAYS, minimum: 1, maximum: 90, scopes: ["organization"], effect: "live",
}, ...brandSettings, ...interfaceSettings], { "zh-CN": settingsZhCN });

/** Variables the workspace's tools read, which are not settings of the server. */
export const toolVariables = [
  "WORKSPACE_TEST_DATABASE_URL",
  "WORKSPACE_TEST_S3_ENDPOINT",
  "WORKSPACE_TEST_S3_BUCKET",
  "WORKSPACE_TEST_S3_ACCESS_KEY_ID",
  "WORKSPACE_TEST_S3_SECRET_ACCESS_KEY",
  "WORKSPACE_POSTGRES_PORT",
  "WORKSPACE_SERVER",
  "WORKSPACE_FEATURES",
  "WORKSPACE_E2E_PACK",
];

/** Refuse an invalid value before a cleanup can shorten a workspace’s history. */
export async function eventStorageDays(configuration: Pick<ConfigurationService, "value">, organization: string): Promise<EventStorageDays> {
  const value = await configuration.value<string>("workspace.events.storageDays", { organization });
  const days = EVENT_STORAGE_DAYS.options.find(days => String(days) === value);
  if (!days) throw new WorkspaceError("invalid_input", "Unknown event storage period.");
  return days;
}
