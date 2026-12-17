import type { JsonSchema } from "@open-workspace/core/capability";
import type { FileSyncFreshness, FileSyncFreshnessStatus } from "@open-workspace/core/data-sync";
import type { EventDefinition } from "@open-workspace/core/event";

/*
 * BP52 Data Sync in Flows: Three-Layer Connections, Published Nodes & Safeguards
 * (2026-12-06 plan supplement section 4).
 *
 * - Layer 1 (organization): managed by organization administrators; granted to departments, groups, or people.
 * - Layer 2 (department): managed by delegated department administrators holding `departments.connections`,
 *   strictly within their scope and granted only to people/departments inside their scope.
 * - Layer 3 (personal): added by members where `automation.personalConnections.policy` allows it
 *   (default "everyone", read-only); writing out of the workspace is a decision 0042 safety floor requiring
 *   explicit approval; immediately stops on member offboarding; credentials never transfer.
 */

export const PERSONAL_CONNECTIONS_POLICY = "automation.personalConnections.policy";
export const PERSONAL_CONNECTIONS_DEPARTMENTS = "automation.personalConnections.departmentIds";
export const PERSONAL_CONNECTIONS_GROUPS = "automation.personalConnections.groupIds";
export const PERSONAL_CONNECTIONS_OUTBOUND_WRITE = "automation.personalConnections.outboundWrite";
export const RUN_DETAILS_RETENTION_DAYS = "automation.runDetailsRetentionDays";

/** Maximum number of sample rows persisted in run history for any data step (BP52 section 4.2). */
export const MAX_RUN_SAMPLE_ROWS = 20;
/** Default and maximum row cap on published database queries and ad-hoc queries. */
export const DEFAULT_ROW_LIMIT = 1000;
export const MAX_ROW_LIMIT = 10_000;
/** Default maximum concurrent queries per database connection (BP52 section 4.2). */
export const DEFAULT_MAX_CONCURRENT_QUERIES = 2;
/**
 * Default run details retention in days (BP52 section 4.2).
 * Based on published industry defaults: Microsoft Power Automate (28-day default run history retention)
 * and Zapier (30-day default task history retention).
 */
export const DEFAULT_RUN_DETAILS_RETENTION_DAYS = 30;

export const DATA_NODE_READ_STEP = "automation.datanode.read";
export const DATA_NODE_WRITE_STEP = "automation.datanode.write";
export const DATA_SYNC_STEP = "automation.datasync.sync";
export const DATA_ADHOC_SQL_STEP = "automation.datasync.adhoc";
export const dataSyncStepIds = [DATA_NODE_READ_STEP, DATA_NODE_WRITE_STEP, DATA_SYNC_STEP, DATA_ADHOC_SQL_STEP] as const;

export const dataConnectionLayers = ["organization", "department", "personal"] as const;
export type DataConnectionLayer = (typeof dataConnectionLayers)[number];

export const sqlServiceKinds = ["oracle", "clickhouse", "databricks", "snowflake"] as const;
export type SqlServiceKind = (typeof sqlServiceKinds)[number];
export const dataConnectionKinds = ["sqlite", "postgres", "http", "mysql", ...sqlServiceKinds] as const;
export function isSqlService(kind: DataConnectionKind): kind is SqlServiceKind {
  return sqlServiceKinds.some(value => value === kind);
}
export type DataConnectionKind = (typeof dataConnectionKinds)[number];

export const dataConnectionAccessModes = ["read_only", "read_write"] as const;
export type DataConnectionAccessMode = (typeof dataConnectionAccessModes)[number];

export const personalConnectionPolicies = ["nobody", "selected", "everyone"] as const;
export type PersonalConnectionPolicy = (typeof personalConnectionPolicies)[number];

export const personalOutboundWritePolicies = ["forbidden", "ask_first"] as const;
export type PersonalOutboundWritePolicy = (typeof personalOutboundWritePolicies)[number];

export const dataNodeKinds = ["database_query", "http_operation"] as const;
export type DataNodeKind = (typeof dataNodeKinds)[number];

export const dataNodeAccessModes = ["read", "write"] as const;
export type DataNodeAccessMode = (typeof dataNodeAccessModes)[number];

export const callerBindingTargets = ["caller.id", "caller.email", "caller.department", "caller.departmentPath"] as const;
export type CallerBindingTarget = (typeof callerBindingTargets)[number];

export const dataNodeGrantSubjectKinds = ["department", "group", "user", "organization.role"] as const;
export type DataNodeGrantSubjectKind = (typeof dataNodeGrantSubjectKinds)[number];

/** Optional allowed execution window for protecting source databases (e.g., 22:00–06:00 night-only). */
export interface AllowedRunWindow {
  /** Inclusive start hour in [0, 23] in `timezone`. */
  startHour: number;
  /** Exclusive end hour in [0, 24] in `timezone`. When endHour < startHour, window wraps across midnight (e.g. 22..6). */
  endHour: number;
  /** IANA time zone name, e.g. "UTC" or "Asia/Shanghai". */
  timezone: string;
  /** Optional allowed days of week (0 = Sunday .. 6 = Saturday). Empty or omitted means every day. */
  daysOfWeek?: number[];
}

/** Non-secret configuration stored on a data connection. Credentials are always sealed in SECRETS. */
export interface DataConnectionConfig {
  /** SQLite file path (sqlite connections). */
  sqlitePath?: string;
  /** PostgreSQL host, port, database, user, ssl (password/connectionString sealed separately). */
  host?: string;
  port?: number;
  database?: string;
  warehouse?: string;
  schema?: string;
  user?: string;
  ssl?: boolean;
  /** HTTP auth mode and optional custom header name (bearer token / API key / password sealed separately). */
  authKind?: "none" | "bearer" | "header" | "basic";
  headerName?: string;
  username?: string;
  /** Default HTTP timeout in milliseconds (default 30_000, max 120_000). */
  timeoutMs?: number;
}

/** Safe public/admin view of a data connection — NEVER contains secrets or passwords. */
export interface DataConnectionView {
  id: string;
  layer: DataConnectionLayer;
  departmentId?: string;
  departmentName?: string;
  ownerUserId?: string;
  ownerName?: string;
  name: string;
  description: string;
  kind: DataConnectionKind;
  /** Sanitized host/base URL/display address without credentials. */
  address: string;
  config: DataConnectionConfig;
  secretSet: boolean;
  accessMode: DataConnectionAccessMode;
  allowAdhocSql: boolean;
  maxConcurrentQueries: number;
  allowedRunWindow?: AllowedRunWindow;
  enabled: boolean;
  disabledReason?: string;
  disabledBy?: string;
  disabledAt?: number;
  lastUsedAt?: number;
  runCount: number;
  version: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

/** Parameter field shown as an ordinary form field in the Flow editor and Copilot tool schema. */
export interface DataNodeParameterField {
  name: string;
  label?: string;
  type: "string" | "number" | "integer" | "boolean";
  required?: boolean;
  description?: string;
  defaultValue?: string | number | boolean;
  options?: string[];
}

export interface DataNodeQuerySpec {
  /** Strictly parameterized SQL query using :paramName or $1/$2 placeholders (never string-interpolated). */
  queryTemplate: string;
  /** Ordered list of parameter names corresponding to positional $1..$N placeholders when using positional syntax. */
  parameterOrder?: string[];
}

export interface DataNodeHttpSpec {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path appended under the connection's base URL (e.g. "/api/receivables"). */
  path: string;
  /** Optional query param mappings: key -> literal or "{{paramName}}" placeholder. */
  queryParams?: Record<string, string>;
  /** Optional extra headers: key -> literal or "{{paramName}}". */
  headers?: Record<string, string>;
  /** Optional JSON body template for write operations. */
  bodyTemplate?: unknown;
  /** Optional dot-path inside JSON response where the array of row objects lives (e.g. "data.rows"). */
  rowsPath?: string;
}

export type DataNodeSpec = DataNodeQuerySpec | DataNodeHttpSpec;

/** Immutable version record for a published data node. */
export interface DataNodeVersionView {
  nodeId: string;
  version: number;
  /** Omitted for non-admin callers so SQL/HTTP implementation details are never leaked. */
  spec?: DataNodeSpec;
  parameterSchema: DataNodeParameterField[];
  callerBindings: Record<string, CallerBindingTarget>;
  allowedTables: string[];
  allowedColumns: string[];
  rowLimit: number;
  sensitivityLabelId?: string;
  sensitivityLabelName?: string;
  sensitivityLabelValues?: Record<string, string | number | boolean>;
  createdAt: number;
  createdBy: string;
}

/** Admin / department-admin view of a published data node. */
export interface DataNodeAdminView {
  id: string;
  connectionId: string;
  connectionName?: string;
  layer: "organization" | "department";
  departmentId?: string;
  departmentName?: string;
  name: string;
  icon: string;
  description: string;
  kind: DataNodeKind;
  accessMode: DataNodeAccessMode;
  currentVersion: number;
  enabled: boolean;
  disabledReason?: string;
  adminContact?: string;
  /** Omitted for delegated department admins viewing organization-layer nodes for onward granting (never leaks SQL/HTTP specs). */
  spec?: DataNodeSpec;
  parameterSchema: DataNodeParameterField[];
  callerBindings: Record<string, CallerBindingTarget>;
  allowedTables: string[];
  allowedColumns: string[];
  rowLimit: number;
  sensitivityLabelId?: string;
  sensitivityLabelName?: string;
  sensitivityLabelValues?: Record<string, string | number | boolean>;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

/**
 * Member / Flow-author view of a permitted published node.
 * Deliberately excludes connection address, credentials, and SQL/HTTP spec (BP52 section 4.1).
 */
export interface UsableDataNode {
  id: string;
  name: string;
  icon: string;
  description: string;
  layer: "organization" | "department";
  kind: DataNodeKind;
  accessMode: DataNodeAccessMode;
  currentVersion: number;
  /** Only user-supplied parameters (caller-bound parameters are omitted and filled strictly server-side). */
  parameterSchema: DataNodeParameterField[];
  /** Names of parameters resolved automatically from the caller's identity/department (informational only). */
  callerBoundFields: string[];
  sensitivityLabelId?: string;
  sensitivityLabelName?: string;
  allowAdhocSql: boolean;
  /** Exposed only when both the connection and the caller's grant permit direct queries. */
  adhocConnectionId?: string;
}

/** Hierarchical grant on a published data node (BP52 section 4.1). */
export interface DataNodeGrantView {
  id: string;
  nodeId: string;
  parentGrantId?: string;
  subjectKind: DataNodeGrantSubjectKind;
  subjectId: string;
  subjectName?: string;
  includeDescendants: boolean;
  canRegrant: boolean;
  allowAdhocSql: boolean;
  grantedBy: string;
  grantedAt: number;
}

/** Column signature persisted for schema drift detection (BP52 section 4.2). */
export interface DataSyncColumnSchema {
  name: string;
  type: "string" | "number" | "boolean" | "null" | "object";
}

export interface SchemaDriftTypeChange {
  column: string;
  expected: DataSyncColumnSchema["type"];
  actual: DataSyncColumnSchema["type"];
}

export interface SchemaDriftDiff {
  expected: DataSyncColumnSchema[];
  actual: DataSyncColumnSchema[];
  missing: string[];
  added: string[];
  typeChanges: SchemaDriftTypeChange[];
  detectedAt: number;
  runId: string;
}

export interface DataSyncSchemaView {
  flowId: string;
  stepKey: string;
  columns: DataSyncColumnSchema[];
  updatedAt: number;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
  drift?: SchemaDriftDiff;
}

/** Summary kept in run history for data steps: counts + at most 20 sample rows, NEVER bulk data. */
export interface DataSyncStepSummary {
  nodeId?: string;
  nodeName?: string;
  nodeVersion?: number;
  connectionId?: string;
  connectionName?: string;
  rowCount: number;
  columnNames: string[];
  sampleRows: Record<string, unknown>[];
  offset?: number;
  next?: number;
  snapshot?: string;
  aggregate?: { operation: string; column?: string; value: number | null; count: number };
  truncated?: boolean;
  targetFileId?: string;
  appliedLabelId?: string;
  appliedLabelName?: string;
  schemaStatus?: "initial" | "matched" | "paused_schema_drift";
  drift?: SchemaDriftDiff;
  note?: string;
}

/** Upgrade notice when a flow pins an older published node version than the current version. */
export interface NodeUpgradeNotice {
  stepName: string;
  pointer: string;
  nodeId: string;
  nodeName: string;
  pinnedVersion: number;
  latestVersion: number;
}

export type { FileSyncFreshness, FileSyncFreshnessStatus };

// Shared JSON schemas

export const allowedRunWindowSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["startHour", "endHour", "timezone"],
  properties: {
    startHour: { type: "integer", minimum: 0, maximum: 23, description: "Inclusive start hour (0–23) in the specified timezone." },
    endHour: { type: "integer", minimum: 0, maximum: 24, description: "Exclusive end hour (0–24). Values smaller than startHour wrap overnight." },
    timezone: { type: "string", minLength: 1, maxLength: 100, description: "IANA time zone identifier, such as UTC or Asia/Shanghai." },
    daysOfWeek: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, description: "Optional allowed days of week (0=Sun..6=Sat)." },
  },
};

export const dataConnectionConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    sqlitePath: { type: "string", maxLength: 1000, description: "File path to a SQLite database (when allowed by deployment rules)." },
    host: { type: "string", maxLength: 255, description: "Database host name or address." },
    port: { type: "integer", minimum: 1, maximum: 65535, description: "Database TCP port." },
    database: { type: "string", maxLength: 200, description: "Database name." },
    warehouse: { type: "string", maxLength: 255, description: "Databricks SQL warehouse ID or Snowflake warehouse name." },
    schema: { type: "string", maxLength: 255, description: "Default schema for Databricks or Snowflake." },
    user: { type: "string", maxLength: 200, description: "Database username." },
    ssl: { type: "boolean", description: "Whether TLS/SSL is enabled." },
    authKind: { enum: ["none", "bearer", "header", "basic"], description: "HTTP authentication scheme." },
    headerName: { type: "string", maxLength: 100, description: "Custom HTTP auth header name when authKind is header." },
    username: { type: "string", maxLength: 200, description: "HTTP basic auth username." },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 120_000, description: "Request/query timeout in milliseconds." },
  },
};

export const dataConnectionViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "layer", "name", "description", "kind", "address", "config", "secretSet", "accessMode", "allowAdhocSql", "maxConcurrentQueries", "enabled", "runCount", "version", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    layer: { enum: [...dataConnectionLayers] },
    departmentId: { type: "string" },
    departmentName: { type: "string" },
    ownerUserId: { type: "string" },
    ownerName: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
    kind: { enum: [...dataConnectionKinds] },
    address: { type: "string" },
    config: dataConnectionConfigSchema,
    secretSet: { type: "boolean" },
    accessMode: { enum: [...dataConnectionAccessModes] },
    allowAdhocSql: { type: "boolean" },
    maxConcurrentQueries: { type: "integer", minimum: 1 },
    allowedRunWindow: allowedRunWindowSchema,
    enabled: { type: "boolean" },
    disabledReason: { type: "string" },
    disabledBy: { type: "string" },
    disabledAt: { type: "number" },
    lastUsedAt: { type: "number" },
    runCount: { type: "integer", minimum: 0 },
    version: { type: "integer", minimum: 1 },
    createdAt: { type: "number" },
    createdBy: { type: "string" },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};

export const dataNodeParameterFieldSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "type"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
    label: { type: "string", maxLength: 120 },
    type: { enum: ["string", "number", "integer", "boolean"] },
    required: { type: "boolean" },
    description: { type: "string", maxLength: 400 },
    defaultValue: { type: ["string", "number", "boolean"] },
    options: { type: "array", items: { type: "string" }, maxItems: 100 },
  },
};

export const dataNodeSpecSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    queryTemplate: { type: "string", minLength: 1, maxLength: 20_000, description: "Parameterized SQL query using :name or $1 placeholders." },
    parameterOrder: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 100 },
    method: { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
    path: { type: "string", maxLength: 2000 },
    queryParams: { type: "object", additionalProperties: { type: "string" } },
    headers: { type: "object", additionalProperties: { type: "string" } },
    bodyTemplate: { description: "Optional JSON body template for HTTP operations." },
    rowsPath: { type: "string", maxLength: 200 },
  },
};

export const dataNodeAdminViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "connectionId", "layer", "name", "icon", "description", "kind", "accessMode", "currentVersion", "enabled", "parameterSchema", "callerBindings", "allowedTables", "allowedColumns", "rowLimit", "createdAt", "createdBy", "updatedAt", "updatedBy"],
  properties: {
    id: { type: "string" },
    connectionId: { type: "string" },
    connectionName: { type: "string" },
    layer: { enum: ["organization", "department"] },
    departmentId: { type: "string" },
    departmentName: { type: "string" },
    name: { type: "string" },
    icon: { type: "string" },
    description: { type: "string" },
    kind: { enum: [...dataNodeKinds] },
    accessMode: { enum: [...dataNodeAccessModes] },
    currentVersion: { type: "integer", minimum: 1 },
    enabled: { type: "boolean" },
    disabledReason: { type: "string" },
    adminContact: { type: "string" },
    spec: dataNodeSpecSchema,
    parameterSchema: { type: "array", items: dataNodeParameterFieldSchema },
    callerBindings: { type: "object", additionalProperties: { enum: [...callerBindingTargets] } },
    allowedTables: { type: "array", items: { type: "string" } },
    allowedColumns: { type: "array", items: { type: "string" } },
    rowLimit: { type: "integer", minimum: 1, maximum: MAX_ROW_LIMIT },
    sensitivityLabelId: { type: "string" },
    sensitivityLabelName: { type: "string" },
    sensitivityLabelValues: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
    createdAt: { type: "number" },
    createdBy: { type: "string" },
    updatedAt: { type: "number" },
    updatedBy: { type: "string" },
  },
};

export const usableDataNodeSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "icon", "description", "layer", "kind", "accessMode", "currentVersion", "parameterSchema", "callerBoundFields", "allowAdhocSql"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    icon: { type: "string" },
    description: { type: "string" },
    layer: { enum: ["organization", "department"] },
    kind: { enum: [...dataNodeKinds] },
    accessMode: { enum: [...dataNodeAccessModes] },
    currentVersion: { type: "integer", minimum: 1 },
    parameterSchema: { type: "array", items: dataNodeParameterFieldSchema },
    callerBoundFields: { type: "array", items: { type: "string" } },
    sensitivityLabelId: { type: "string" },
    sensitivityLabelName: { type: "string" },
    allowAdhocSql: { type: "boolean" },
    adhocConnectionId: { type: "string" },
  },
};

export const dataNodeGrantViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "nodeId", "subjectKind", "subjectId", "includeDescendants", "canRegrant", "allowAdhocSql", "grantedBy", "grantedAt"],
  properties: {
    id: { type: "string" },
    nodeId: { type: "string" },
    parentGrantId: { type: "string" },
    subjectKind: { enum: [...dataNodeGrantSubjectKinds] },
    subjectId: { type: "string" },
    subjectName: { type: "string" },
    includeDescendants: { type: "boolean" },
    canRegrant: { type: "boolean" },
    allowAdhocSql: { type: "boolean" },
    grantedBy: { type: "string" },
    grantedAt: { type: "number" },
  },
};

export const dataSyncColumnSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "type"],
  properties: {
    name: { type: "string" },
    type: { enum: ["string", "number", "boolean", "null", "object"] },
  },
};

export const schemaDriftDiffSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["expected", "actual", "missing", "added", "typeChanges", "detectedAt", "runId"],
  properties: {
    expected: { type: "array", items: dataSyncColumnSchema },
    actual: { type: "array", items: dataSyncColumnSchema },
    missing: { type: "array", items: { type: "string" } },
    added: { type: "array", items: { type: "string" } },
    typeChanges: {
      type: "array",
      items: {
        type: "object",
        required: ["column", "expected", "actual"],
        properties: { column: { type: "string" }, expected: { type: "string" }, actual: { type: "string" } },
      },
    },
    detectedAt: { type: "number" },
    runId: { type: "string" },
  },
};

export const dataSyncStepSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["rowCount", "columnNames", "sampleRows"],
  properties: {
    nodeId: { type: "string" },
    nodeName: { type: "string" },
    nodeVersion: { type: "integer" },
    connectionId: { type: "string" },
    connectionName: { type: "string" },
    rowCount: { type: "integer", minimum: 0 },
    columnNames: { type: "array", items: { type: "string" } },
    offset: { type: "integer", minimum: 0 },
    next: { type: "integer", minimum: 0 },
    snapshot: { type: "string" },
    aggregate: {
      type: "object", additionalProperties: false, required: ["operation", "value", "count"],
      properties: {
        operation: { type: "string" }, column: { type: "string" },
        value: { type: ["number", "null"] }, count: { type: "integer", minimum: 0 },
      },
    },
    sampleRows: { type: "array", maxItems: MAX_RUN_SAMPLE_ROWS, items: { type: "object", additionalProperties: true } },
    truncated: { type: "boolean" },
    targetFileId: { type: "string" },
    appliedLabelId: { type: "string" },
    appliedLabelName: { type: "string" },
    schemaStatus: { enum: ["initial", "matched", "paused_schema_drift"] },
    drift: schemaDriftDiffSchema,
    note: { type: "string" },
  },
};

export const fileSyncFreshnessSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fileId", "flowId", "flowName", "syncedAt", "rowCount", "status"],
  properties: {
    fileId: { type: "string" },
    flowId: { type: "string" },
    flowName: { type: "string" },
    nodeId: { type: "string" },
    nodeName: { type: "string" },
    syncedAt: { type: "number" },
    rowCount: { type: "integer", minimum: 0 },
    status: { enum: ["ok", "paused_schema_drift", "failed", "running"] },
    message: { type: "string" },
    canSyncNow: { type: "boolean" },
  },
};

/** Domain events published by BP52 Data Sync in Flows. */
export const dataSyncEvents = {
  connectionChanged: {
    type: "automation.dataconnection.changed",
    version: 1,
    resource: "automation.dataconnection",
    description: "A data connection (organization, department, or personal) was created, updated, or removed.",
    data: {
      type: "object",
      required: ["connectionId", "layer", "action"],
      properties: {
        connectionId: { type: "string", description: "Data connection id." },
        layer: { enum: [...dataConnectionLayers], description: "Connection layer: organization, department, or personal." },
        action: { enum: ["created", "updated", "deleted"], description: "Change that occurred." },
        departmentId: { type: "string", description: "Department id when layer is department." },
      },
    },
  },
  connectionDisabled: {
    type: "automation.dataconnection.disabled",
    version: 1,
    resource: "automation.dataconnection",
    description: "A data connection (including a personal connection killed by an administrator or offboarding) was disabled.",
    data: {
      type: "object",
      required: ["connectionId", "layer", "reason"],
      properties: {
        connectionId: { type: "string", description: "Disabled data connection id." },
        layer: { enum: [...dataConnectionLayers], description: "Connection layer." },
        ownerUserId: { type: "string", description: "Owner user id when a personal connection was disabled." },
        reason: { type: "string", description: "Reason the connection was disabled." },
      },
    },
  },
  nodeChanged: {
    type: "automation.datanode.changed",
    version: 1,
    resource: "automation.datanode",
    description: "A published data node was created, updated to a new version, disabled, enabled, or deleted.",
    data: {
      type: "object",
      required: ["nodeId", "action", "version"],
      properties: {
        nodeId: { type: "string", description: "Published data node id." },
        action: { enum: ["created", "updated", "versioned", "disabled", "enabled", "deleted"], description: "Lifecycle change." },
        version: { type: "integer", minimum: 1, description: "Current version number of the node." },
      },
    },
  },
  grantChanged: {
    type: "automation.datanode.grant.changed",
    version: 1,
    resource: "automation.datanode",
    description: "A grant on a published data node was created or revoked (including cascaded downstream revocations).",
    data: {
      type: "object",
      required: ["nodeId", "action", "grantIds"],
      properties: {
        nodeId: { type: "string", description: "Published data node id." },
        action: { enum: ["granted", "revoked"], description: "Whether grants were created or revoked." },
        grantIds: { type: "array", items: { type: "string" }, description: "Affected grant ids (including cascaded descendants on revoke)." },
      },
    },
  },
  schemaDrift: {
    type: "automation.datasync.schemadrift",
    version: 1,
    resource: "automation.flow",
    description: "A data-sync step detected schema drift against its last known columns, paused the flow, and notified the owner.",
    data: {
      type: "object",
      required: ["flowId", "stepKey", "runId", "missing", "added"],
      properties: {
        flowId: { type: "string", description: "Paused flow id." },
        stepKey: { type: "string", description: "Data-sync step key." },
        runId: { type: "string", description: "Run id that detected drift." },
        missing: { type: "array", items: { type: "string" }, description: "Expected columns missing from the incoming result." },
        added: { type: "array", items: { type: "string" }, description: "Unexpected columns added in the incoming result." },
      },
    },
  },
  syncCompleted: {
    type: "automation.datasync.completed",
    version: 1,
    resource: "automation.flow",
    description: "A data-sync step synced rows into a workspace spreadsheet or smart table and recorded freshness metadata.",
    data: {
      type: "object",
      required: ["flowId", "fileId", "rowCount"],
      properties: {
        flowId: { type: "string", description: "Flow id that ran the sync." },
        fileId: { type: "string", description: "Target spreadsheet or smart table file id." },
        nodeId: { type: "string", description: "Published data node id when synced from a node." },
        rowCount: { type: "integer", minimum: 0, description: "Number of rows synced." },
        appliedLabelId: { type: "string", description: "Sensitivity label id propagated to the target file, if any." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
