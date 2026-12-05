import type { Migration } from "./migration.ts";

/*
 * BP46 — Performance indexes for 300-seat single-machine hot paths (PRF-001 to PRF-003):
 *   - `file_marks (workspace_id, user_id)`: queried on every Drive list, search, and open (PK begins with file_id).
 *   - `grants (workspace_id, subject_kind, subject_id)`: queried by `grantsOf()` without `resource_type`.
 *   - `files (workspace_id, created_at, id)`: ordered catalog scan in Drive listing.
 *   - `workspace_department_members (workspace_id, department_id)`: workspace-scoped department member counts/lookups.
 */

const indexes = `
  CREATE INDEX IF NOT EXISTS file_marks_workspace_user ON file_marks (workspace_id, user_id);
  CREATE INDEX IF NOT EXISTS grants_workspace_subject ON grants (workspace_id, subject_kind, subject_id);
  CREATE INDEX IF NOT EXISTS files_workspace_created ON files (workspace_id, created_at, id);
  CREATE INDEX IF NOT EXISTS workspace_department_members_dept ON workspace_department_members (workspace_id, department_id);
`;

export const performanceMigration: Migration = {
  id: 570,
  name: "performance indexes for 300-seat Drive, access and department hot paths (BP46)",
  sqlite: indexes,
  postgres: indexes,
};
