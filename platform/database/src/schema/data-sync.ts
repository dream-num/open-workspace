import type {
  StoredDataConnection, StoredDataNode, StoredDataNodeGrant, StoredDataNodeVersion, StoredDataSyncSchema, StoredFileSyncFreshness,
} from "@open-workspace/automation-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP52 Data Sync in Flows (2026-12-06 supplement section 4, migration 585):
 * - Adds optional policy rules JSON (`noExternalSharing`, `noDownload`) to BP30 `drive_label_definitions`
 * - `automation_data_connections`: three-layer data connections (organization, department, personal)
 * - `automation_data_nodes`: published operations from organization/department connections
 * - `automation_data_node_versions`: immutable version snapshots per published node
 * - `automation_data_node_grants`: hierarchical grants with cascading revocation (`parent_grant_id`)
 * - `automation_data_sync_schemas`: schema drift snapshots & diffs per flow data-sync step
 * - `automation_file_sync_freshness`: sync freshness metadata for synced spreadsheets & smart tables
 *
 * Every new `workspace_id` table cascades transitively on delete from `workspaces (id)`.
 */

const tables = (big: string) => `
  ALTER TABLE drive_label_definitions ADD COLUMN rules_json TEXT;

  CREATE TABLE automation_data_connections (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    layer TEXT NOT NULL CHECK (layer IN ('organization', 'department', 'personal')),
    department_id TEXT,
    owner_user_id TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('sqlite', 'postgres', 'http')),
    address TEXT NOT NULL,
    config_json TEXT NOT NULL,
    secret_ref TEXT,
    access_mode TEXT NOT NULL CHECK (access_mode IN ('read_only', 'read_write')),
    allow_adhoc_sql INTEGER NOT NULL DEFAULT 0,
    max_concurrent_queries INTEGER NOT NULL DEFAULT 2,
    allowed_run_window_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    disabled_reason TEXT,
    disabled_by TEXT,
    disabled_at ${big},
    last_used_at ${big},
    run_count INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX automation_data_connections_layer ON automation_data_connections (workspace_id, layer);
  CREATE INDEX automation_data_connections_owner ON automation_data_connections (workspace_id, owner_user_id);
  CREATE INDEX automation_data_connections_dept ON automation_data_connections (workspace_id, department_id);

  CREATE TABLE automation_data_nodes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    layer TEXT NOT NULL CHECK (layer IN ('organization', 'department')),
    department_id TEXT,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'database',
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('database_query', 'http_operation')),
    access_mode TEXT NOT NULL CHECK (access_mode IN ('read', 'write')),
    current_version INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    disabled_reason TEXT,
    admin_contact TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, connection_id) REFERENCES automation_data_connections (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX automation_data_nodes_connection ON automation_data_nodes (workspace_id, connection_id);

  CREATE TABLE automation_data_node_versions (
    workspace_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    spec_json TEXT NOT NULL,
    parameter_schema_json TEXT NOT NULL,
    caller_bindings_json TEXT NOT NULL,
    allowed_tables_json TEXT NOT NULL,
    allowed_columns_json TEXT NOT NULL,
    row_limit INTEGER NOT NULL DEFAULT 1000,
    sensitivity_label_id TEXT,
    sensitivity_label_values_json TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, node_id, version),
    FOREIGN KEY (workspace_id, node_id) REFERENCES automation_data_nodes (workspace_id, id) ON DELETE CASCADE
  );

  CREATE TABLE automation_data_node_grants (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    parent_grant_id TEXT,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('department', 'group', 'user')),
    subject_id TEXT NOT NULL,
    include_descendants INTEGER NOT NULL DEFAULT 1,
    can_regrant INTEGER NOT NULL DEFAULT 0,
    allow_adhoc_sql INTEGER NOT NULL DEFAULT 0,
    granted_by TEXT NOT NULL,
    granted_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, node_id) REFERENCES automation_data_nodes (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, parent_grant_id) REFERENCES automation_data_node_grants (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX automation_data_node_grants_node ON automation_data_node_grants (workspace_id, node_id);
  CREATE INDEX automation_data_node_grants_parent ON automation_data_node_grants (workspace_id, parent_grant_id);

  CREATE TABLE automation_data_sync_schemas (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    flow_id TEXT NOT NULL,
    step_key TEXT NOT NULL,
    columns_json TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    acknowledged_at ${big},
    acknowledged_by TEXT,
    drift_json TEXT,
    PRIMARY KEY (workspace_id, flow_id, step_key)
  );

  CREATE TABLE automation_file_sync_freshness (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    flow_id TEXT NOT NULL,
    flow_name TEXT NOT NULL,
    node_id TEXT,
    node_name TEXT,
    synced_at ${big} NOT NULL,
    row_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('ok', 'paused_schema_drift', 'failed', 'running')),
    message TEXT,
    PRIMARY KEY (workspace_id, file_id)
  );
`;

export const dataSyncMigration: Migration = {
  id: 585,
  name: "flows data sync: three-layer connections, published nodes, grants, schema drift, freshness and label policy rules",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

// Freeze this list with the migration. Adding a provider later requires a new migration.
const connectionKinds = "'sqlite', 'postgres', 'http', 'mysql', 'oracle', 'clickhouse', 'databricks', 'snowflake'";

export const dataProviderMigration: Migration = {
  id: 856,
  name: "support network database providers in Studio connections",
  // PostgreSQL replaces the old kind constraint in the same transaction.
  removes: { since: "0.1.0" },
  dataMigration: {
    strategy: "copy-table",
    description: "Preserve all connection fields, node versions and grant hierarchies while widening the connection kind check.",
  },
  postgres: `
    ALTER TABLE automation_data_connections DROP CONSTRAINT automation_data_connections_kind_check;
    ALTER TABLE automation_data_connections ADD CONSTRAINT automation_data_connections_kind_check CHECK (kind IN (${connectionKinds}));
  `,
  // SQLite cannot widen a CHECK in place. Dropping the parent cascades to nodes, versions and grants.
  // Save all four tables in this transaction. EXCEPT also handles schema tools with foreign keys off.
  sqlite: `
  CREATE TEMP TABLE saved_connections AS SELECT * FROM automation_data_connections;
  CREATE TEMP TABLE saved_nodes AS SELECT * FROM automation_data_nodes;
  CREATE TEMP TABLE saved_versions AS SELECT * FROM automation_data_node_versions;
  CREATE TEMP TABLE saved_grants AS SELECT * FROM automation_data_node_grants;
  DROP TABLE automation_data_connections;

  CREATE TABLE automation_data_connections (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    layer TEXT NOT NULL CHECK (layer IN ('organization', 'department', 'personal')),
    department_id TEXT,
    owner_user_id TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN (${connectionKinds})),
    address TEXT NOT NULL,
    config_json TEXT NOT NULL,
    secret_ref TEXT,
    access_mode TEXT NOT NULL CHECK (access_mode IN ('read_only', 'read_write')),
    allow_adhoc_sql INTEGER NOT NULL DEFAULT 0,
    max_concurrent_queries INTEGER NOT NULL DEFAULT 2,
    allowed_run_window_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    disabled_reason TEXT,
    disabled_by TEXT,
    disabled_at INTEGER,
    last_used_at INTEGER,
    run_count INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX automation_data_connections_layer ON automation_data_connections (workspace_id, layer);
  CREATE INDEX automation_data_connections_owner ON automation_data_connections (workspace_id, owner_user_id);
  CREATE INDEX automation_data_connections_dept ON automation_data_connections (workspace_id, department_id);

  INSERT INTO automation_data_connections SELECT * FROM saved_connections;
  INSERT INTO automation_data_nodes SELECT * FROM saved_nodes EXCEPT SELECT * FROM automation_data_nodes;
  INSERT INTO automation_data_node_versions SELECT * FROM saved_versions EXCEPT SELECT * FROM automation_data_node_versions;
  INSERT INTO automation_data_node_grants SELECT * FROM saved_grants EXCEPT SELECT * FROM automation_data_node_grants;
  DROP TABLE saved_grants;
  DROP TABLE saved_versions;
  DROP TABLE saved_nodes;
  DROP TABLE saved_connections;
  `,
};

/** Ordered so parent tables copy before child tables during SQLite -> PostgreSQL move. */
export const dataSyncTables = [
  "automation_data_connections",
  "automation_data_nodes",
  "automation_data_node_versions",
  "automation_data_node_grants",
  "automation_data_sync_schemas",
  "automation_file_sync_freshness",
] as const;

export interface DataConnectionRow {
  workspace_id: string;
  id: string;
  layer: string;
  department_id: string | null;
  owner_user_id: string | null;
  name: string;
  description: string;
  kind: string;
  address: string;
  config_json: string;
  secret_ref: string | null;
  access_mode: string;
  allow_adhoc_sql: number | boolean;
  max_concurrent_queries: number | string;
  allowed_run_window_json: string | null;
  enabled: number | boolean;
  disabled_reason: string | null;
  disabled_by: string | null;
  disabled_at: number | string | null;
  last_used_at: number | string | null;
  run_count: number | string;
  version: number | string;
  created_at: number | string;
  created_by: string;
  updated_at: number | string;
  updated_by: string;
}

export const dataConnectionColumns = [
  "workspace_id", "id", "layer", "department_id", "owner_user_id", "name", "description", "kind", "address",
  "config_json", "secret_ref", "access_mode", "allow_adhoc_sql", "max_concurrent_queries", "allowed_run_window_json",
  "enabled", "disabled_reason", "disabled_by", "disabled_at", "last_used_at", "run_count", "version",
  "created_at", "created_by", "updated_at", "updated_by",
].join(", ");

export const dataConnectionValues = (entry: StoredDataConnection) => [
  entry.workspace, entry.id, entry.layer, entry.departmentId ?? null, entry.ownerUserId ?? null,
  entry.name, entry.description, entry.kind, entry.address, JSON.stringify(entry.config), entry.secretRef ?? null,
  entry.accessMode, entry.allowAdhocSql ? 1 : 0, entry.maxConcurrentQueries,
  entry.allowedRunWindow ? JSON.stringify(entry.allowedRunWindow) : null,
  entry.enabled ? 1 : 0, entry.disabledReason ?? null, entry.disabledBy ?? null, entry.disabledAt ?? null,
  entry.lastUsedAt ?? null, entry.runCount, entry.version, entry.createdAt, entry.createdBy, entry.updatedAt, entry.updatedBy,
];

export const dataConnectionFromRow = (row: DataConnectionRow): StoredDataConnection => ({
  workspace: row.workspace_id,
  id: row.id,
  layer: row.layer as StoredDataConnection["layer"],
  ...(row.department_id ? { departmentId: row.department_id } : {}),
  ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
  name: row.name,
  description: row.description,
  kind: row.kind as StoredDataConnection["kind"],
  address: row.address,
  config: JSON.parse(row.config_json),
  ...(row.secret_ref ? { secretRef: row.secret_ref } : {}),
  accessMode: row.access_mode as StoredDataConnection["accessMode"],
  allowAdhocSql: Boolean(row.allow_adhoc_sql),
  maxConcurrentQueries: Number(row.max_concurrent_queries),
  ...(row.allowed_run_window_json ? { allowedRunWindow: JSON.parse(row.allowed_run_window_json) } : {}),
  enabled: Boolean(row.enabled),
  ...(row.disabled_reason ? { disabledReason: row.disabled_reason } : {}),
  ...(row.disabled_by ? { disabledBy: row.disabled_by } : {}),
  ...(row.disabled_at !== null ? { disabledAt: Number(row.disabled_at) } : {}),
  ...(row.last_used_at !== null ? { lastUsedAt: Number(row.last_used_at) } : {}),
  runCount: Number(row.run_count),
  version: Number(row.version),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

export interface DataNodeRow {
  workspace_id: string;
  id: string;
  connection_id: string;
  layer: string;
  department_id: string | null;
  name: string;
  icon: string;
  description: string;
  kind: string;
  access_mode: string;
  current_version: number | string;
  enabled: number | boolean;
  disabled_reason: string | null;
  admin_contact: string | null;
  created_at: number | string;
  created_by: string;
  updated_at: number | string;
  updated_by: string;
}

export const dataNodeColumns = [
  "workspace_id", "id", "connection_id", "layer", "department_id", "name", "icon", "description", "kind",
  "access_mode", "current_version", "enabled", "disabled_reason", "admin_contact",
  "created_at", "created_by", "updated_at", "updated_by",
].join(", ");

export const dataNodeValues = (entry: StoredDataNode) => [
  entry.workspace, entry.id, entry.connectionId, entry.layer, entry.departmentId ?? null,
  entry.name, entry.icon, entry.description, entry.kind, entry.accessMode, entry.currentVersion,
  entry.enabled ? 1 : 0, entry.disabledReason ?? null, entry.adminContact ?? null,
  entry.createdAt, entry.createdBy, entry.updatedAt, entry.updatedBy,
];

export const dataNodeFromRow = (row: DataNodeRow): StoredDataNode => ({
  workspace: row.workspace_id,
  id: row.id,
  connectionId: row.connection_id,
  layer: row.layer as StoredDataNode["layer"],
  ...(row.department_id ? { departmentId: row.department_id } : {}),
  name: row.name,
  icon: row.icon,
  description: row.description,
  kind: row.kind as StoredDataNode["kind"],
  accessMode: row.access_mode as StoredDataNode["accessMode"],
  currentVersion: Number(row.current_version),
  enabled: Boolean(row.enabled),
  ...(row.disabled_reason ? { disabledReason: row.disabled_reason } : {}),
  ...(row.admin_contact ? { adminContact: row.admin_contact } : {}),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

export interface DataNodeVersionRow {
  workspace_id: string;
  node_id: string;
  version: number | string;
  spec_json: string;
  parameter_schema_json: string;
  caller_bindings_json: string;
  allowed_tables_json: string;
  allowed_columns_json: string;
  row_limit: number | string;
  sensitivity_label_id: string | null;
  sensitivity_label_values_json: string | null;
  created_at: number | string;
  created_by: string;
}

export const dataNodeVersionColumns = [
  "workspace_id", "node_id", "version", "spec_json", "parameter_schema_json", "caller_bindings_json",
  "allowed_tables_json", "allowed_columns_json", "row_limit", "sensitivity_label_id", "sensitivity_label_values_json",
  "created_at", "created_by",
].join(", ");

export const dataNodeVersionValues = (entry: StoredDataNodeVersion) => [
  entry.workspace, entry.nodeId, entry.version, JSON.stringify(entry.spec), JSON.stringify(entry.parameterSchema),
  JSON.stringify(entry.callerBindings), JSON.stringify(entry.allowedTables), JSON.stringify(entry.allowedColumns),
  entry.rowLimit, entry.sensitivityLabelId ?? null,
  entry.sensitivityLabelValues ? JSON.stringify(entry.sensitivityLabelValues) : null,
  entry.createdAt, entry.createdBy,
];

export const dataNodeVersionFromRow = (row: DataNodeVersionRow): StoredDataNodeVersion => ({
  workspace: row.workspace_id,
  nodeId: row.node_id,
  version: Number(row.version),
  spec: JSON.parse(row.spec_json),
  parameterSchema: JSON.parse(row.parameter_schema_json),
  callerBindings: JSON.parse(row.caller_bindings_json),
  allowedTables: JSON.parse(row.allowed_tables_json),
  allowedColumns: JSON.parse(row.allowed_columns_json),
  rowLimit: Number(row.row_limit),
  ...(row.sensitivity_label_id ? { sensitivityLabelId: row.sensitivity_label_id } : {}),
  ...(row.sensitivity_label_values_json ? { sensitivityLabelValues: JSON.parse(row.sensitivity_label_values_json) } : {}),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
});

export interface DataNodeGrantRow {
  workspace_id: string;
  id: string;
  node_id: string;
  parent_grant_id: string | null;
  subject_kind: string;
  subject_id: string;
  include_descendants: number | boolean;
  can_regrant: number | boolean;
  allow_adhoc_sql: number | boolean;
  granted_by: string;
  granted_at: number | string;
}

export const dataNodeGrantColumns = [
  "workspace_id", "id", "node_id", "parent_grant_id", "subject_kind", "subject_id",
  "include_descendants", "can_regrant", "allow_adhoc_sql", "granted_by", "granted_at",
].join(", ");

export const dataNodeGrantValues = (entry: StoredDataNodeGrant) => [
  entry.workspace, entry.id, entry.nodeId, entry.parentGrantId ?? null, entry.subjectKind, entry.subjectId,
  entry.includeDescendants ? 1 : 0, entry.canRegrant ? 1 : 0, entry.allowAdhocSql ? 1 : 0,
  entry.grantedBy, entry.grantedAt,
];

export const dataNodeGrantFromRow = (row: DataNodeGrantRow): StoredDataNodeGrant => ({
  workspace: row.workspace_id,
  id: row.id,
  nodeId: row.node_id,
  ...(row.parent_grant_id ? { parentGrantId: row.parent_grant_id } : {}),
  subjectKind: row.subject_kind as StoredDataNodeGrant["subjectKind"],
  subjectId: row.subject_id,
  includeDescendants: Boolean(row.include_descendants),
  canRegrant: Boolean(row.can_regrant),
  allowAdhocSql: Boolean(row.allow_adhoc_sql),
  grantedBy: row.granted_by,
  grantedAt: Number(row.granted_at),
});

export interface DataSyncSchemaRow {
  workspace_id: string;
  flow_id: string;
  step_key: string;
  columns_json: string;
  updated_at: number | string;
  acknowledged_at: number | string | null;
  acknowledged_by: string | null;
  drift_json: string | null;
}

export const dataSyncSchemaColumns = [
  "workspace_id", "flow_id", "step_key", "columns_json", "updated_at", "acknowledged_at", "acknowledged_by", "drift_json",
].join(", ");

export const dataSyncSchemaValues = (entry: StoredDataSyncSchema) => [
  entry.workspace, entry.flowId, entry.stepKey, JSON.stringify(entry.columns), entry.updatedAt,
  entry.acknowledgedAt ?? null, entry.acknowledgedBy ?? null, entry.drift ? JSON.stringify(entry.drift) : null,
];

export const dataSyncSchemaFromRow = (row: DataSyncSchemaRow): StoredDataSyncSchema => ({
  workspace: row.workspace_id,
  flowId: row.flow_id,
  stepKey: row.step_key,
  columns: JSON.parse(row.columns_json),
  updatedAt: Number(row.updated_at),
  ...(row.acknowledged_at !== null ? { acknowledgedAt: Number(row.acknowledged_at) } : {}),
  ...(row.acknowledged_by ? { acknowledgedBy: row.acknowledged_by } : {}),
  ...(row.drift_json ? { drift: JSON.parse(row.drift_json) } : {}),
});

export interface FileSyncFreshnessRow {
  workspace_id: string;
  file_id: string;
  flow_id: string;
  flow_name: string;
  node_id: string | null;
  node_name: string | null;
  synced_at: number | string;
  row_count: number | string;
  status: string;
  message: string | null;
}

export const fileSyncFreshnessColumns = [
  "workspace_id", "file_id", "flow_id", "flow_name", "node_id", "node_name", "synced_at", "row_count", "status", "message",
].join(", ");

export const fileSyncFreshnessValues = (entry: StoredFileSyncFreshness) => [
  entry.workspace, entry.fileId, entry.flowId, entry.flowName, entry.nodeId ?? null, entry.nodeName ?? null,
  entry.syncedAt, entry.rowCount, entry.status, entry.message ?? null,
];

export const fileSyncFreshnessFromRow = (row: FileSyncFreshnessRow): StoredFileSyncFreshness => ({
  workspace: row.workspace_id,
  fileId: row.file_id,
  flowId: row.flow_id,
  flowName: row.flow_name,
  ...(row.node_id ? { nodeId: row.node_id } : {}),
  ...(row.node_name ? { nodeName: row.node_name } : {}),
  syncedAt: Number(row.synced_at),
  rowCount: Number(row.row_count),
  status: row.status as StoredFileSyncFreshness["status"],
  ...(row.message ? { message: row.message } : {}),
});
