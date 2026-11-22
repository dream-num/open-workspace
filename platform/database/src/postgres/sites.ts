import type { SitesRepository } from "@open-workspace/sites-server/repository";
import {
  projectRow, projectValues, proposalRow, proposalValues, releaseRow, releaseValues, versionRow, versionValues,
  type ProjectRow, type ProposalRow, type ReleaseRow, type VersionRow,
} from "../schema/sites.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresSites(database: PostgresDatabase): SitesRepository {
  return repositoryOf<SitesRepository>(database, {
    project: async (on, workspace, id) => {
      const row = (await on.query<ProjectRow>("SELECT * FROM site_projects WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && projectRow(row);
    },
    projects: async (on, workspace, ids) => (ids
      ? await on.query<ProjectRow>("SELECT * FROM site_projects WHERE workspace_id = $1 AND id = ANY($2) ORDER BY created_at, id", [workspace, ids])
      : await on.query<ProjectRow>("SELECT * FROM site_projects WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(projectRow),
    projectAt: async (on, workspace, address) => {
      const row = (await on.query<ProjectRow>("SELECT * FROM site_projects WHERE workspace_id = $1 AND address = $2", [workspace, address])).rows[0];
      return row && projectRow(row);
    },
    addProject: async (on, entry) => ((await on.query(`INSERT INTO site_projects (workspace_id, id, version, address, theme, navigation, logo, editors_publish, release_id,
      created_at, created_by, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (workspace_id, id) DO NOTHING`,
    projectValues(entry))).rowCount ?? 0) > 0,
    putProject: async (on, entry, expected) => {
      const [workspace, id, ...rest] = projectValues(entry);
      return ((await on.query(`UPDATE site_projects SET version = $1, address = $2, theme = $3, navigation = $4, logo = $5, editors_publish = $6, release_id = $7,
        created_at = $8, created_by = $9, updated_at = $10, updated_by = $11 WHERE workspace_id = $12 AND id = $13 AND version = $14`,
      [...rest, workspace, id, expected])).rowCount ?? 0) > 0;
    },
    async removeProject(on, workspace, id) {
      await on.query("DELETE FROM site_projects WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      for (const table of ["site_versions", "site_releases", "site_proposals"]) await on.query(`DELETE FROM ${table} WHERE workspace_id = $1 AND site_id = $2`, [workspace, id]);
    },
    version: async (on, workspace, site, number) => {
      const row = (await on.query<VersionRow>("SELECT * FROM site_versions WHERE workspace_id = $1 AND site_id = $2 AND version = $3", [workspace, site, number])).rows[0];
      return row && versionRow(row);
    },
    versions: async (on, workspace, site, limit) => (await on.query<VersionRow>(
      "SELECT * FROM site_versions WHERE workspace_id = $1 AND site_id = $2 ORDER BY version DESC LIMIT $3", [workspace, site, limit])).rows.map(versionRow),
    async addVersion(on, entry) {
      await on.query("INSERT INTO site_versions (workspace_id, site_id, version, files, created_at, created_by, via) VALUES ($1, $2, $3, $4, $5, $6, $7)", versionValues(entry));
    },
    blobs: async (on, workspace, hashes) => {
      if (!hashes.length) return new Map();
      const rows = (await on.query<{ hash: string; body: string }>("SELECT hash, body FROM site_blobs WHERE workspace_id = $1 AND hash = ANY($2)", [workspace, hashes])).rows;
      return new Map(rows.map((row) => [row.hash, row.body]));
    },
    async putBlob(on, workspace, hash, body, size) {
      await on.query("INSERT INTO site_blobs (workspace_id, hash, body, size) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, hash) DO NOTHING", [workspace, hash, body, size]);
    },
    release: async (on, workspace, id) => {
      const row = (await on.query<ReleaseRow>("SELECT * FROM site_releases WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && releaseRow(row);
    },
    releases: async (on, workspace, site) => (await on.query<ReleaseRow>(
      "SELECT * FROM site_releases WHERE workspace_id = $1 AND site_id = $2 ORDER BY number DESC", [workspace, site])).rows.map(releaseRow),
    async addRelease(on, entry) {
      await on.query(`INSERT INTO site_releases (workspace_id, id, site_id, number, version, published_at, published_by, via, restored_from)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, releaseValues(entry));
    },
    proposal: async (on, workspace, id) => {
      const row = (await on.query<ProposalRow>("SELECT * FROM site_proposals WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && proposalRow(row);
    },
    proposals: async (on, workspace, site) => (await on.query<ProposalRow>(
      "SELECT * FROM site_proposals WHERE workspace_id = $1 AND site_id = $2 ORDER BY created_at DESC, id DESC", [workspace, site])).rows.map(proposalRow),
    async putProposal(on, entry) {
      await on.query(`INSERT INTO site_proposals (workspace_id, id, site_id, kind, content, note, proposed_by, via, state, created_at, decided_at, decided_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, content = excluded.content, note = excluded.note, state = excluded.state,
          decided_at = excluded.decided_at, decided_by = excluded.decided_by`, proposalValues(entry));
    },
  });
}
