import type { AssignmentRecord, DepartmentRegionRecord, MigrationRecord, RegionRecord } from "@open-workspace/region-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Regions (modules/region, G9; GLB-055, GLB-058). The regions are the deployment's own, so their rows name no
 * organization. An organization has at most one assignment, and none while it belongs to the deployment's own
 * region. A move keeps what is asked of it in columns (whose it is, between which regions, where it stands) and the
 * rest of its record, the plan and the trail, as JSON text. `active` is 1 until the move has ended, and one
 * organization has at most one such row: the index refuses a second.
 */
const tables = (big: string) => `
  CREATE TABLE region_regions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    place TEXT,
    storage TEXT NOT NULL,
    processing TEXT NOT NULL,
    version INTEGER NOT NULL,
    registered_at ${big} NOT NULL,
    changed_at ${big} NOT NULL,
    changed_by TEXT NOT NULL
  );
  CREATE TABLE region_assignments (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    region_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    assigned_at ${big} NOT NULL,
    assigned_by TEXT NOT NULL,
    migration_id TEXT
  );
  CREATE INDEX region_assignments_region ON region_assignments (region_id);
  CREATE TABLE region_migrations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_region TEXT NOT NULL,
    target_region TEXT NOT NULL,
    state TEXT NOT NULL,
    active INTEGER NOT NULL,
    requested_at ${big} NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX region_migrations_newest ON region_migrations (workspace_id, requested_at);
  CREATE UNIQUE INDEX region_migrations_active ON region_migrations (workspace_id) WHERE active = 1;
`;

const departmentAssignmentsTable = (big: string) => `
  CREATE TABLE region_department_assignments (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    department_id TEXT NOT NULL,
    region_id TEXT NOT NULL,
    assigned_at ${big} NOT NULL,
    assigned_by TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (workspace_id, department_id)
  );
  CREATE INDEX region_department_assignments_region ON region_department_assignments (workspace_id, region_id);
`;

/** G9's one step: the region module's tables. An addition: existing rows are untouched and need no move. */
export const regionMigration: Migration = {
  id: 168, name: "regions, the region an organization belongs to, and moves between regions",
  sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};
export const regionDepartmentMigration: Migration = {
  id: 576, name: "department-level data region assignments",
  sqlite: departmentAssignmentsTable("INTEGER"), postgres: departmentAssignmentsTable("BIGINT"),
};
export const regionMigrations: Migration[] = [regionMigration, regionDepartmentMigration];
export const regionTables = ["region_regions", "region_assignments", "region_migrations", "region_department_assignments"] as const;

const ended = (state: string) => state === "completed" || state === "failed" || state === "cancelled";

export interface RegionRow { id: string; name: string; place: string | null; storage: string; processing: string; version: number | string; registered_at: number | string; changed_at: number | string; changed_by: string }
export const regionValues = (region: RegionRecord) =>
  [region.id, region.name, region.place ?? null, JSON.stringify(region.storage), JSON.stringify(region.processing), region.version, region.registeredAt, region.changedAt, JSON.stringify(region.changedBy)];
export const regionRow = (row: RegionRow): RegionRecord => ({
  id: row.id, name: row.name, ...(row.place !== null ? { place: row.place } : {}), storage: JSON.parse(row.storage), processing: JSON.parse(row.processing),
  version: Number(row.version), registeredAt: Number(row.registered_at), changedAt: Number(row.changed_at), changedBy: JSON.parse(row.changed_by),
});

export interface AssignmentRow { workspace_id: string; region_id: string; version: number | string; assigned_at: number | string; assigned_by: string; migration_id: string | null }
export const assignmentValues = (assignment: AssignmentRecord) =>
  [assignment.workspace, assignment.region, assignment.version, assignment.assignedAt, JSON.stringify(assignment.assignedBy), assignment.migration ?? null];
export const assignmentRow = (row: AssignmentRow): AssignmentRecord => ({
  workspace: row.workspace_id, region: row.region_id, version: Number(row.version), assignedAt: Number(row.assigned_at), assignedBy: JSON.parse(row.assigned_by),
  ...(row.migration_id !== null ? { migration: row.migration_id } : {}),
});

export interface MigrationRow { workspace_id: string; id: string; source_region: string; target_region: string; state: string; active: number | string; requested_at: number | string; record: string }
/** The columns are what is asked by; the record holds everything else, and is read back with the columns over it. */
export function migrationValues(migration: MigrationRecord) {
  const { id, workspace, source, target, state, requestedAt, ...rest } = migration;
  return [workspace, id, source, target, state, ended(state) ? 0 : 1, requestedAt, JSON.stringify(rest)];
}
export const migrationRow = (row: MigrationRow): MigrationRecord => ({
  ...JSON.parse(row.record) as Omit<MigrationRecord, "id" | "workspace" | "source" | "target" | "state" | "requestedAt">,
  id: row.id, workspace: row.workspace_id, source: row.source_region, target: row.target_region, state: row.state as MigrationRecord["state"], requestedAt: Number(row.requested_at),
});

export interface DepartmentRegionRow {
  workspace_id: string; department_id: string; region_id: string; assigned_at: number | string; assigned_by: string; note: string | null;
}
export const departmentRegionValues = (entry: DepartmentRegionRecord) => [
  entry.workspace, entry.departmentId, entry.region, entry.assignedAt, JSON.stringify(entry.assignedBy), entry.note ?? null,
];
export const departmentRegionRow = (row: DepartmentRegionRow): DepartmentRegionRecord => ({
  workspace: row.workspace_id, departmentId: row.department_id, region: row.region_id,
  assignedAt: Number(row.assigned_at), assignedBy: JSON.parse(row.assigned_by),
  ...(row.note !== null ? { note: row.note } : {}),
});
