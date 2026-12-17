import type { Migration } from "./migration.ts";

// No foreign key to Drive. Deleting the source cannot silently destroy a retained revision.
const materials = `
  UPDATE workspace_retention_rules SET app = 'projects' WHERE app = 'decisions';
  UPDATE workspace_legal_holds SET app = 'projects' WHERE app = 'decisions';
  UPDATE config_values SET key = 'projects.managerVisibility' WHERE key = 'decisions.managerVisibility';
  UPDATE config_history SET key = 'projects.managerVisibility' WHERE key = 'decisions.managerVisibility';
  UPDATE config_exception_orders SET key = 'projects.managerVisibility' WHERE key = 'decisions.managerVisibility';
  UPDATE config_values SET value = replace(value, '"decisions"', '"projects"')
    WHERE key IN ('workspace.servicesOff', 'workspace.startPage');
  UPDATE config_history SET value = replace(value, '"decisions"', '"projects"')
    WHERE key IN ('workspace.servicesOff', 'workspace.startPage');
  UPDATE workspace_admin_roles SET privileges_json = replace(privileges_json, '"admin.decisions.manage"', '"admin.projects.manage"');
  UPDATE workspace_admin_role_assignments SET privileges_override_json = replace(privileges_override_json, '"admin.decisions.manage"', '"admin.projects.manage"');
  UPDATE workspace_admin_scopes SET privileges_json = replace(privileges_json, '"admin.decisions.manage"', '"admin.projects.manage"');
  UPDATE oauth_grant_items SET resource_kind = CASE WHEN resource_kind = 'decisions.goal' THEN 'projects.project' ELSE 'projects.' || substr(resource_kind, 11) END WHERE resource_kind LIKE 'decisions.%';
  UPDATE grants SET resource_type = CASE WHEN resource_type = 'decisions.goal' THEN 'projects.project' ELSE 'projects.' || substr(resource_type, 11) END WHERE resource_type LIKE 'decisions.%';
  UPDATE resource_settings SET resource_type = CASE WHEN resource_type = 'decisions.goal' THEN 'projects.project' ELSE 'projects.' || substr(resource_type, 11) END WHERE resource_type LIKE 'decisions.%';
  UPDATE protected_places SET resource_type = CASE WHEN resource_type = 'decisions.goal' THEN 'projects.project' ELSE 'projects.' || substr(resource_type, 11) END WHERE resource_type LIKE 'decisions.%';
  UPDATE decision_goal_bindings SET resource_type = CASE WHEN resource_type = 'decisions.goal' THEN 'projects.project' ELSE 'projects.' || substr(resource_type, 11) END WHERE resource_type LIKE 'decisions.%';
  CREATE TABLE project_material_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    digest TEXT NOT NULL,
    payload TEXT NOT NULL,
    source_owner TEXT,
    source_drive TEXT,
    PRIMARY KEY (workspace_id, project_id, binding_id)
  );
`;

export const projectMaterialMigration: Migration = {
  id: 863,
  name: "projects: preserve exact linked file revisions and their embedded parts",
  sqlite: materials,
  postgres: materials,
};
