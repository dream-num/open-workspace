import type { HiddenStarter, LabelDefinition, OrgTemplateKind, OrgTemplateStatus } from "@open-workspace/core/document-management";
import type { StoredFileLabel } from "@open-workspace/drive-server/repository";
import type { LibraryTypeRecord, OrgTemplateEntry, OrgTemplateRecord } from "@open-workspace/office-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP30 Document management (DOCM-002, DOCM-004):
 * - drive_label_definitions: organization-defined classification labels and typed fields
 * - drive_file_labels: label & field-value assignments attached to Drive files/folders
 * - office_org_templates: organization template gallery records with frozen Univer snapshots
 */

const tables = (big: string) => `
  CREATE TABLE drive_label_definitions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT,
    fields_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'archived')),
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX drive_label_definitions_state ON drive_label_definitions (workspace_id, state);

  CREATE TABLE drive_file_labels (
    workspace_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    label_id TEXT NOT NULL,
    values_json TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, file_id, label_id),
    FOREIGN KEY (workspace_id, file_id) REFERENCES files (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, label_id) REFERENCES drive_label_definitions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX drive_file_labels_label ON drive_file_labels (workspace_id, label_id);

  CREATE TABLE office_org_templates (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'General',
    source_file_id TEXT,
    snapshot_json TEXT NOT NULL,
    preview TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('published', 'archived')),
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_org_templates_kind ON office_org_templates (workspace_id, kind, status);
`;

export const documentManagementMigration: Migration = {
  id: 505,
  name: "document management: drive labels and office organization templates",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

// Keep the original category on untyped records. A retired type continues to own its templates.
const library = `
  CREATE TABLE office_template_types (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('deployment', 'organization', 'department')),
    department_id TEXT,
    position INTEGER NOT NULL,
    archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
    version INTEGER NOT NULL,
    CHECK ((scope = 'department') = (department_id IS NOT NULL))
  );
  CREATE INDEX office_template_types_scope ON office_template_types (workspace_id, scope, department_id);
  ALTER TABLE office_org_templates ADD COLUMN type_id TEXT REFERENCES office_template_types (id) ON DELETE CASCADE;
  CREATE INDEX office_templates_by_type ON office_org_templates (type_id, status);
`;

export const templateLibraryMigration: Migration = {
  id: 868, name: "shared template types and scoped publication", sqlite: library, postgres: library,
};

const visibility = `
  CREATE TABLE office_hidden_starters (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('deployment', 'organization', 'department')),
    department_id TEXT NOT NULL DEFAULT '',
    CHECK ((scope = 'department') = (department_id <> '')),
    PRIMARY KEY (workspace_id, kind, id, scope, department_id)
  );
  CREATE UNIQUE INDEX office_hidden_starters_deployment ON office_hidden_starters (kind, id) WHERE scope = 'deployment';
`;

export const starterVisibilityMigration: Migration = {
  id: 869, name: "scoped visibility of built-in templates", sqlite: visibility, postgres: visibility,
};

export interface HiddenStarterRow extends Omit<HiddenStarter, "departmentId"> {
  department_id: string;
}
export const hiddenStarter = ({ kind, id, scope, department_id }: HiddenStarterRow): HiddenStarter =>
  ({ kind, id, scope, ...(department_id ? { departmentId: department_id } : {}) });

export const documentManagementTables = [
  "office_hidden_starters",
  "drive_label_definitions",
  "drive_file_labels",
  "office_template_types",
  "office_org_templates",
] as const;

export interface LabelDefinitionRow {
  workspace_id: string;
  id: string;
  name: string;
  description: string;
  color: string | null;
  fields_json: string;
  rules_json?: string | null;
  state: string;
  version: number | string;
  created_at: number | string;
  created_by: string;
  updated_at: number | string;
  updated_by: string;
}

export const labelDefinitionColumns = [
  "workspace_id", "id", "name", "description", "color", "fields_json", "rules_json", "state", "version",
  "created_at", "created_by", "updated_at", "updated_by",
] as const;

export const labelDefinitionValues = (workspace: string, def: LabelDefinition) => [
  workspace, def.id, def.name, def.description, def.color ?? null, JSON.stringify(def.fields),
  def.rules ? JSON.stringify(def.rules) : null,
  def.state, def.version, def.createdAt, def.createdBy, def.updatedAt, def.updatedBy,
];

export const labelDefinitionFromRow = (row: LabelDefinitionRow): LabelDefinition => ({
  id: row.id,
  name: row.name,
  description: row.description,
  ...(row.color ? { color: row.color as LabelDefinition["color"] } : {}),
  fields: JSON.parse(row.fields_json),
  ...(row.rules_json ? { rules: JSON.parse(row.rules_json) } : {}),
  state: row.state as LabelDefinition["state"],
  version: Number(row.version),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

export interface FileLabelRuleRow { file_id: string; name: string; rules_json: string }

export const fileLabelRulesQuery = (workspace: string, requested?: string) => `
  SELECT a.file_id, d.name, d.rules_json
  FROM drive_file_labels a JOIN drive_label_definitions d
    ON d.workspace_id = a.workspace_id AND d.id = a.label_id
  WHERE a.workspace_id = ${workspace}${requested ? ` AND a.file_id IN (${requested})` : ""}
    AND d.state = 'active' AND d.rules_json <> ''
  ORDER BY a.file_id, a.label_id`;

export const fileLabelRuleFromRow = (row: FileLabelRuleRow) => ({
  fileId: row.file_id, name: row.name, rules: JSON.parse(row.rules_json) as LabelDefinition["rules"],
});

export interface FileLabelRow {
  workspace_id: string;
  file_id: string;
  label_id: string;
  values_json: string;
  updated_at: number | string;
  updated_by: string;
}

export const fileLabelColumns = ["workspace_id", "file_id", "label_id", "values_json", "updated_at", "updated_by"] as const;

export const fileLabelValues = (workspace: string, record: StoredFileLabel) => [
  workspace, record.fileId, record.labelId, JSON.stringify(record.values), record.updatedAt, record.updatedBy,
];

export const fileLabelFromRow = (row: FileLabelRow): StoredFileLabel => ({
  fileId: row.file_id,
  labelId: row.label_id,
  values: JSON.parse(row.values_json),
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

export interface LibraryTypeRow {
  workspace_id: string;
  id: string;
  kind: OrgTemplateKind;
  name: string;
  scope: LibraryTypeRecord["scope"];
  department_id: string | null;
  position: number;
  archived: number;
  version: number;
}

export const templateTypeValues = (type: LibraryTypeRecord) => [
  type.id, type.workspace, type.kind, type.name, type.scope, type.departmentId ?? null, type.position, Number(type.archived), type.version,
];

export const templateTypeFromRow = (row: LibraryTypeRow): LibraryTypeRecord => ({
  id: row.id, workspace: row.workspace_id, kind: row.kind, name: row.name, scope: row.scope,
  ...(row.department_id ? { departmentId: row.department_id } : {}),
  position: row.position, archived: Boolean(row.archived), version: row.version,
});

export const deploymentTemplates = "type_id IN (SELECT id FROM office_template_types WHERE scope = 'deployment')";

export interface OrgTemplateRow {
  type_id: string | null;
  workspace_id: string;
  id: string;
  kind: string;
  title: string;
  description: string;
  category: string;
  source_file_id: string | null;
  snapshot_json: string;
  preview: string;
  status: string;
  version: number | string;
  created_at: number | string;
  created_by: string;
  updated_at: number | string;
  updated_by: string;
}

export const orgTemplateColumns = [
  "workspace_id", "id", "kind", "title", "description", "category", "source_file_id",
  "snapshot_json", "preview", "status", "version", "created_at", "created_by", "updated_at", "updated_by", "type_id",
] as const;

/** What a list of templates reads: everything but the content, which carries its pictures inline. */
export const orgTemplateEntryColumns = orgTemplateColumns.filter((column) => column !== "snapshot_json");

export const orgTemplateValues = (record: OrgTemplateRecord) => [
  record.workspace, record.id, record.kind, record.title, record.description, record.category,
  record.sourceFileId ?? null, JSON.stringify(record.snapshot), record.preview, record.status,
  record.version, record.createdAt, record.createdBy, record.updatedAt, record.updatedBy, record.typeId ?? null,
];

export const orgTemplateFromRow = (row: OrgTemplateRow): OrgTemplateRecord => ({ ...orgTemplateEntryFromRow(row), snapshot: JSON.parse(row.snapshot_json) });

export const orgTemplateEntryFromRow = (row: Omit<OrgTemplateRow, "snapshot_json">): OrgTemplateEntry => ({
  workspace: row.workspace_id,
  id: row.id,
  kind: row.kind as OrgTemplateKind,
  ...(row.type_id ? { typeId: row.type_id } : {}),
  title: row.title,
  description: row.description,
  category: row.category,
  ...(row.source_file_id !== null ? { sourceFileId: row.source_file_id } : {}),
  preview: row.preview,
  status: row.status as OrgTemplateStatus,
  version: Number(row.version),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});
