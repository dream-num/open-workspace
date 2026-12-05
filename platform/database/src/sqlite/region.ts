import type { RegionRepository } from "@open-workspace/region-server/repository";
import {
  assignmentRow, assignmentValues, departmentRegionRow, departmentRegionValues, migrationRow, migrationValues, regionRow, regionValues,
  type AssignmentRow, type DepartmentRegionRow, type MigrationRow, type RegionRow,
} from "../schema/region.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteRegions(database: SqliteDatabase): RegionRepository {
  const sql = (text: string) => database.prepare(text);
  const regions = sql("SELECT * FROM region_regions ORDER BY id");
  const region = sql("SELECT * FROM region_regions WHERE id = ?");
  const putRegion = sql(`INSERT INTO region_regions (id, name, place, storage, processing, version, registered_at, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, place = excluded.place, storage = excluded.storage, processing = excluded.processing,
      version = excluded.version, changed_at = excluded.changed_at, changed_by = excluded.changed_by`);
  const removeRegion = sql("DELETE FROM region_regions WHERE id = ?");
  const assignment = sql("SELECT * FROM region_assignments WHERE workspace_id = ?");
  const assigned = sql("SELECT COUNT(*) AS count FROM region_assignments WHERE region_id = ?");
  const putAssignment = sql(`INSERT INTO region_assignments (workspace_id, region_id, version, assigned_at, assigned_by, migration_id) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id) DO UPDATE SET region_id = excluded.region_id, version = excluded.version, assigned_at = excluded.assigned_at,
      assigned_by = excluded.assigned_by, migration_id = excluded.migration_id`);
  const migration = sql("SELECT * FROM region_migrations WHERE workspace_id = ? AND id = ?");
  const migrations = sql("SELECT * FROM region_migrations WHERE workspace_id = ? ORDER BY requested_at DESC, id DESC LIMIT ?");
  const active = sql("SELECT * FROM region_migrations WHERE workspace_id = ? AND active = 1");
  const moving = sql("SELECT COUNT(*) AS count FROM region_migrations WHERE active = 1 AND (source_region = ? OR target_region = ?)");
  const putMigration = sql(`INSERT INTO region_migrations (workspace_id, id, source_region, target_region, state, active, requested_at, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET source_region = excluded.source_region, target_region = excluded.target_region, state = excluded.state,
      active = excluded.active, requested_at = excluded.requested_at, record = excluded.record`);
  const departmentAssignments = sql("SELECT * FROM region_department_assignments WHERE workspace_id = ? ORDER BY department_id");
  const departmentAssignment = sql("SELECT * FROM region_department_assignments WHERE workspace_id = ? AND department_id = ?");
  const putDepartmentAssignment = sql(`INSERT INTO region_department_assignments (workspace_id, department_id, region_id, assigned_at, assigned_by, note) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, department_id) DO UPDATE SET region_id = excluded.region_id, assigned_at = excluded.assigned_at, assigned_by = excluded.assigned_by, note = excluded.note`);
  const removeDepartmentAssignment = sql("DELETE FROM region_department_assignments WHERE workspace_id = ? AND department_id = ?");
  return repositoryOf<RegionRepository>(database, {
    regions: () => (regions.all() as RegionRow[]).map(regionRow),
    region: (id) => { const row = region.get(id) as RegionRow | undefined; return row && regionRow(row); },
    putRegion: (entry) => void putRegion.run(...regionValues(entry)),
    removeRegion: (id) => removeRegion.run(id).changes > 0,
    assignment: (workspace) => { const row = assignment.get(workspace) as AssignmentRow | undefined; return row && assignmentRow(row); },
    assigned: (id) => Number((assigned.get(id) as { count: number }).count),
    putAssignment: (entry) => void putAssignment.run(...assignmentValues(entry)),
    migration: (workspace, id) => { const row = migration.get(workspace, id) as MigrationRow | undefined; return row && migrationRow(row); },
    migrations: (workspace, limit) => (migrations.all(workspace, limit) as MigrationRow[]).map(migrationRow),
    activeMigration: (workspace) => { const row = active.get(workspace) as MigrationRow | undefined; return row && migrationRow(row); },
    moving: (id) => Number((moving.get(id, id) as { count: number }).count),
    putMigration: (entry) => void putMigration.run(...migrationValues(entry)),
    departmentAssignments: (workspace) => (departmentAssignments.all(workspace) as DepartmentRegionRow[]).map(departmentRegionRow),
    departmentAssignment: (workspace, departmentId) => {
      const row = departmentAssignment.get(workspace, departmentId) as DepartmentRegionRow | undefined;
      return row && departmentRegionRow(row);
    },
    putDepartmentAssignment: (entry) => void putDepartmentAssignment.run(...departmentRegionValues(entry)),
    removeDepartmentAssignment: (workspace, departmentId) => removeDepartmentAssignment.run(workspace, departmentId).changes > 0,
  // The residency check is asked by other modules wherever they are, also inside a change of their own: its reads
  // take part in that transaction instead of being refused there.
  }, { joins: true });
}
