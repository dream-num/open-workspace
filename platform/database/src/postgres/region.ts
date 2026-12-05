import type { RegionRepository } from "@open-workspace/region-server/repository";
import {
  assignmentRow, assignmentValues, departmentRegionRow, departmentRegionValues, migrationRow, migrationValues, regionRow, regionValues,
  type AssignmentRow, type DepartmentRegionRow, type MigrationRow, type RegionRow,
} from "../schema/region.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresRegions(database: PostgresDatabase): RegionRepository {
  return repositoryOf<RegionRepository>(database, {
    regions: async (on) => (await on.query<RegionRow>("SELECT * FROM region_regions ORDER BY id")).rows.map(regionRow),
    async region(on, id) {
      const row = (await on.query<RegionRow>("SELECT * FROM region_regions WHERE id = $1", [id])).rows[0];
      return row && regionRow(row);
    },
    async putRegion(on, entry) {
      await on.query(`INSERT INTO region_regions (id, name, place, storage, processing, version, registered_at, changed_at, changed_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, place = excluded.place, storage = excluded.storage, processing = excluded.processing,
          version = excluded.version, changed_at = excluded.changed_at, changed_by = excluded.changed_by`, regionValues(entry));
    },
    removeRegion: async (on, id) => ((await on.query("DELETE FROM region_regions WHERE id = $1", [id])).rowCount ?? 0) > 0,
    async assignment(on, workspace) {
      const row = (await on.query<AssignmentRow>("SELECT * FROM region_assignments WHERE workspace_id = $1", [workspace])).rows[0];
      return row && assignmentRow(row);
    },
    assigned: async (on, id) => Number((await on.query<{ count: string }>("SELECT COUNT(*) AS count FROM region_assignments WHERE region_id = $1", [id])).rows[0].count),
    async putAssignment(on, entry) {
      await on.query(`INSERT INTO region_assignments (workspace_id, region_id, version, assigned_at, assigned_by, migration_id) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id) DO UPDATE SET region_id = excluded.region_id, version = excluded.version, assigned_at = excluded.assigned_at,
          assigned_by = excluded.assigned_by, migration_id = excluded.migration_id`, assignmentValues(entry));
    },
    async migration(on, workspace, id) {
      const row = (await on.query<MigrationRow>("SELECT * FROM region_migrations WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && migrationRow(row);
    },
    migrations: async (on, workspace, limit) =>
      (await on.query<MigrationRow>("SELECT * FROM region_migrations WHERE workspace_id = $1 ORDER BY requested_at DESC, id DESC LIMIT $2", [workspace, limit])).rows.map(migrationRow),
    async activeMigration(on, workspace) {
      const row = (await on.query<MigrationRow>("SELECT * FROM region_migrations WHERE workspace_id = $1 AND active = 1", [workspace])).rows[0];
      return row && migrationRow(row);
    },
    moving: async (on, id) =>
      Number((await on.query<{ count: string }>("SELECT COUNT(*) AS count FROM region_migrations WHERE active = 1 AND (source_region = $1 OR target_region = $1)", [id])).rows[0].count),
    async putMigration(on, entry) {
      await on.query(`INSERT INTO region_migrations (workspace_id, id, source_region, target_region, state, active, requested_at, record) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE SET source_region = excluded.source_region, target_region = excluded.target_region, state = excluded.state,
          active = excluded.active, requested_at = excluded.requested_at, record = excluded.record`, migrationValues(entry));
    },
    departmentAssignments: async (on, workspace) =>
      (await on.query<DepartmentRegionRow>("SELECT * FROM region_department_assignments WHERE workspace_id = $1 ORDER BY department_id", [workspace])).rows.map(departmentRegionRow),
    async departmentAssignment(on, workspace, departmentId) {
      const row = (await on.query<DepartmentRegionRow>("SELECT * FROM region_department_assignments WHERE workspace_id = $1 AND department_id = $2", [workspace, departmentId])).rows[0];
      return row && departmentRegionRow(row);
    },
    async putDepartmentAssignment(on, entry) {
      await on.query(`INSERT INTO region_department_assignments (workspace_id, department_id, region_id, assigned_at, assigned_by, note) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, department_id) DO UPDATE SET region_id = excluded.region_id, assigned_at = excluded.assigned_at,
          assigned_by = excluded.assigned_by, note = excluded.note`, departmentRegionValues(entry));
    },
    removeDepartmentAssignment: async (on, workspace, departmentId) =>
      ((await on.query("DELETE FROM region_department_assignments WHERE workspace_id = $1 AND department_id = $2", [workspace, departmentId])).rowCount ?? 0) > 0,
  // The residency check is asked by other modules wherever they are, also inside a change of their own: its reads
  // take part in that transaction instead of being refused there.
  }, { lock: "region", joins: true });
}
