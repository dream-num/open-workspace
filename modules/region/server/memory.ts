import { migrationEnded, type AssignmentRecord, type DepartmentRegionRecord, type MigrationRecord, type RegionRecord, type RegionRepository } from "./repository.ts";

/* Regions, assignments and moves in memory: the repository's second implementation, for tests. */
export function memoryRegions(): RegionRepository {
  let state = {
    regions: new Map<string, RegionRecord>(),
    assignments: new Map<string, AssignmentRecord>(),
    migrations: new Map<string, MigrationRecord>(),
    departmentAssignments: new Map<string, DepartmentRegionRecord>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (workspace: string, id: string) => `${workspace}\n${id}`;
  const store: RegionRepository = {
    async regions() { return [...state.regions.values()].sort((left, right) => left.id.localeCompare(right.id)).map(copy); },
    async region(id) { const found = state.regions.get(id); return found && copy(found); },
    async putRegion(region) { state.regions.set(region.id, copy(region)); },
    async removeRegion(id) { return state.regions.delete(id); },
    async assignment(workspace) { const found = state.assignments.get(workspace); return found && copy(found); },
    async assigned(region) { return [...state.assignments.values()].filter((entry) => entry.region === region).length; },
    async putAssignment(assignment) { state.assignments.set(assignment.workspace, copy(assignment)); },
    async migration(workspace, id) { const found = state.migrations.get(key(workspace, id)); return found && copy(found); },
    async migrations(workspace, limit) {
      return [...state.migrations.values()].filter((entry) => entry.workspace === workspace)
        .sort((left, right) => right.requestedAt - left.requestedAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async activeMigration(workspace) {
      const found = [...state.migrations.values()].find((entry) => entry.workspace === workspace && !migrationEnded(entry.state));
      return found && copy(found);
    },
    async moving(region) {
      return [...state.migrations.values()].filter((entry) => !migrationEnded(entry.state) && (entry.source === region || entry.target === region)).length;
    },
    async putMigration(migration) { state.migrations.set(key(migration.workspace, migration.id), copy(migration)); },
    async departmentAssignments(workspace) {
      return [...state.departmentAssignments.values()]
        .filter((entry) => entry.workspace === workspace)
        .sort((left, right) => left.departmentId.localeCompare(right.departmentId))
        .map(copy);
    },
    async departmentAssignment(workspace, departmentId) {
      const found = state.departmentAssignments.get(key(workspace, departmentId));
      return found && copy(found);
    },
    async putDepartmentAssignment(entry) {
      state.departmentAssignments.set(key(entry.workspace, entry.departmentId), copy(entry));
    },
    async removeDepartmentAssignment(workspace, departmentId) {
      return state.departmentAssignments.delete(key(workspace, departmentId));
    },
    async atomically(change) {
      const before = {
        regions: new Map(state.regions),
        assignments: new Map(state.assignments),
        migrations: new Map(state.migrations),
        departmentAssignments: new Map(state.departmentAssignments),
      };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
