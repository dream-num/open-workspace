import type { SitesRepository } from "@open-workspace/sites-server/repository";
import {
  homeRow, homeValues, projectRow, projectValues, proposalRow, proposalValues, releaseRow, releaseValues, versionRow, versionValues,
  type HomeRow, type ProjectRow, type ProposalRow, type ReleaseRow, type VersionRow,
} from "../schema/sites.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresSites(database: PostgresDatabase): SitesRepository {
  return repositoryOf<SitesRepository>(database, {
    async listForIndex(on, workspace, after, limit) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM site_projects WHERE workspace_id=$1 AND id>$2 AND release_id IS NOT NULL ORDER BY id LIMIT $3", [workspace, after, limit]);
      return rows.map(row => row.id);
    },
    async retainFile(on, workspace, holder, pin) {
      const matching = await on.query("SELECT 1 FROM file_contents WHERE workspace_id = $1 AND file_id = $2 AND kind = 'bytes' AND COALESCE(blob_key, file_id) = $3", [workspace, pin.source, pin.key]);
      if (!matching.rows.length) return false;
      await on.query("INSERT INTO retained_file_blobs (workspace_id, holder_id, source_id, sha256, blob_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [workspace, holder, pin.source, pin.hash, pin.key]);
      return true;
    },
    async retainedFile(on, workspace, holder, source, hash) {
      const row = await on.query<{ blob_key: string }>("SELECT blob_key FROM retained_file_blobs WHERE workspace_id = $1 AND holder_id = $2 AND source_id = $3 AND sha256 = $4", [workspace, holder, source, hash]);
      return row.rows[0]?.blob_key;
    },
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
    projectByDomain: async (on, domain) => {
      const row = (await on.query<ProjectRow>("SELECT * FROM site_projects WHERE lower(custom_domain) = lower($1) LIMIT 1", [domain.trim().toLowerCase()])).rows[0];
      return row && projectRow(row);
    },
    publicProjectsByAddress: async (on, address) =>
      (await on.query<ProjectRow>("SELECT * FROM site_projects WHERE public_access = 1 AND release_id IS NOT NULL AND (address = $1 OR id = $1)", [address])).rows.map(projectRow),
    async recordPageView(on, workspace, site, day, path) {
      await on.query(`INSERT INTO site_page_views (workspace_id, site_id, day, path, views) VALUES ($1, $2, $3, $4, 1)
        ON CONFLICT (workspace_id, site_id, day, path) DO UPDATE SET views = site_page_views.views + 1`, [workspace, site, day, path]);
    },
    pageViews: async (on, workspace, site, sinceDay) =>
      (await on.query<{ day: string; path: string; views: number | string }>(
        "SELECT day, path, views FROM site_page_views WHERE workspace_id = $1 AND site_id = $2 AND day >= $3 ORDER BY day, path", [workspace, site, sinceDay],
      )).rows.map((row) => ({ day: row.day, path: row.path, views: Number(row.views) })),
    addProject: async (on, entry) => ((await on.query(`INSERT INTO site_projects (workspace_id, id, version, address, editors_publish, release_id,
      created_at, created_by, updated_at, updated_by, public_access, custom_domain, search_indexing, analytics_id, announcement_banner, unpublished_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) ON CONFLICT (workspace_id, id) DO NOTHING`,
    projectValues(entry))).rowCount ?? 0) > 0,
    putProject: async (on, entry, expected) => {
      const [workspace, id, ...rest] = projectValues(entry);
      return ((await on.query(`UPDATE site_projects SET version = $1, address = $2, editors_publish = $3, release_id = $4,
        created_at = $5, created_by = $6, updated_at = $7, updated_by = $8, public_access = $9, custom_domain = $10, search_indexing = $11,
        analytics_id = $12, announcement_banner = $13, unpublished_at = $14 WHERE workspace_id = $15 AND id = $16 AND version = $17`,
      [...rest, workspace, id, expected])).rowCount ?? 0) > 0;
    },
    async removeProject(on, workspace, id) {
      await on.query("DELETE FROM site_projects WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      for (const table of ["site_versions", "site_releases", "site_proposals", "site_page_views"]) await on.query(`DELETE FROM ${table} WHERE workspace_id = $1 AND site_id = $2`, [workspace, id]);
    },
    version: async (on, workspace, site, number) => {
      const row = (await on.query<VersionRow>("SELECT * FROM site_versions WHERE workspace_id = $1 AND site_id = $2 AND version = $3", [workspace, site, number])).rows[0];
      return row && versionRow(row);
    },
    versions: async (on, workspace, site, limit) => (await on.query<VersionRow>(
      "SELECT * FROM site_versions WHERE workspace_id = $1 AND site_id = $2 ORDER BY version DESC LIMIT $3", [workspace, site, limit])).rows.map(versionRow),
    async addVersion(on, entry) {
      await on.query("INSERT INTO site_versions (workspace_id, site_id, version, files, settings, created_at, created_by, via) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", versionValues(entry));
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
      await on.query(`INSERT INTO site_releases (workspace_id, id, site_id, number, version, published_at, published_by, via, restored_from, media)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, releaseValues(entry));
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
    home: async (on, workspace) => {
      const row = (await on.query<HomeRow>("SELECT * FROM site_home WHERE workspace_id = $1", [workspace])).rows[0];
      return row && homeRow(row);
    },
    putHome: async (on, entry, expected) => {
      if (expected === 0) {
        return ((await on.query(`INSERT INTO site_home (workspace_id, site_id, drive_id, name, logo, theme, navigation, version,
          designated_at, designated_by, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (workspace_id) DO NOTHING`, homeValues(entry))).rowCount ?? 0) > 0;
      }
      const [workspace, ...rest] = homeValues(entry);
      return ((await on.query(`UPDATE site_home SET site_id = $1, drive_id = $2, name = $3, logo = $4, theme = $5, navigation = $6, version = $7,
        designated_at = $8, designated_by = $9, updated_at = $10, updated_by = $11 WHERE workspace_id = $12 AND version = $13`,
      [...rest, workspace, expected])).rowCount ?? 0) > 0;
    },
  }, { lock: "sites", reads: ["access", "config", "drive", "organization"], joins: true });
}
