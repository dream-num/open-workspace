import type { PreservedMaterial, ProjectMaterials } from "@open-workspace/projects-server/material-repository";
import { repositoryOf as postgresRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

interface Store extends ProjectMaterials {
  atomically<T>(work: (repository: ProjectMaterials) => Promise<T>): Promise<T>;
}

function queries(param: (n: number) => string) {
  const project = `workspace_id = ${param(1)} AND project_id = ${param(2)}`;
  const one = project + " AND binding_id = " + param(3);
  return {
    insert: `INSERT INTO project_material_versions (workspace_id, project_id, binding_id, file_id, revision, digest, payload, source_owner, source_drive)
      VALUES (${Array.from({ length: 9 }, (_, i) => param(i + 1)).join(", ")})`,
    find: `SELECT workspace_id AS workspace, project_id AS "projectId", binding_id AS "bindingId", file_id AS "fileId",
      revision, digest, payload, source_owner AS "sourceOwner", source_drive AS "sourceDrive" FROM project_material_versions WHERE ${one}`,
    savedIds: `SELECT binding_id FROM project_material_versions WHERE ${project}`,
    release: `DELETE FROM project_material_versions WHERE ${one}`,
  };
}

const values = (m: PreservedMaterial) => [m.workspace, m.projectId, m.bindingId, m.fileId, m.revision, m.digest, m.payload, m.sourceOwner ?? null, m.sourceDrive ?? null];

export function sqliteProjectMaterials(database: SqliteDatabase): ProjectMaterials {
  const sql = queries(() => "?");
  const insert = database.prepare(sql.insert);
  const find = database.prepare(sql.find);
  const saved = database.prepare(sql.savedIds);
  const release = database.prepare(sql.release);
  return sqliteRepositoryOf<Store>(database, {
    insert: m => { insert.run(...values(m)); },
    find: (workspace, project, id) => {
      const row = find.get(workspace, project, id) as PreservedMaterial | undefined;
      if (!row) return undefined;
      // The SQLite driver also returns query metrics. Expose only the material columns.
      const { projectId, bindingId, fileId, revision, digest, payload, sourceOwner, sourceDrive } = row;
      return { workspace, projectId, bindingId, fileId, revision, digest, payload, sourceOwner, sourceDrive };
    },
    savedIds: (workspace, project) => (saved.all(workspace, project) as { binding_id: string }[]).map(row => String(row.binding_id)),
    release: (workspace, project, id) => { release.run(workspace, project, id); },
  });
}

export function postgresProjectMaterials(database: PostgresDatabase): ProjectMaterials {
  const sql = queries(i => "$" + i);
  return postgresRepositoryOf<Store>(database, {
    insert: async (on, m) => { await on.query(sql.insert, values(m)); },
    find: async (on, workspace, project, id) => (await on.query<PreservedMaterial>(sql.find, [workspace, project, id])).rows[0],
    savedIds: async (on, workspace, project) => (await on.query<{ binding_id: string }>(sql.savedIds, [workspace, project])).rows.map(row => row.binding_id),
    release: async (on, workspace, project, id) => { await on.query(sql.release, [workspace, project, id]); },
  }, { lock: "project-materials" });
}
