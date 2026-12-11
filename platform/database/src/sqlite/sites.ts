import type { SitesRepository } from "@open-workspace/sites-server/repository";
import {
  homeRow, homeValues, projectRow, projectValues, proposalRow, proposalValues, releaseRow, releaseValues, versionRow, versionValues,
  type HomeRow, type ProjectRow, type ProposalRow, type ReleaseRow, type VersionRow,
} from "../schema/sites.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteSites(database: SqliteDatabase): SitesRepository {
  const sql = (text: string) => database.prepare(text);
  const project = sql("SELECT * FROM site_projects WHERE workspace_id = ? AND id = ?");
  const projects = sql("SELECT * FROM site_projects WHERE workspace_id = ? ORDER BY created_at, id");
  const projectAt = sql("SELECT * FROM site_projects WHERE workspace_id = ? AND address = ?");
  const projectByDomain = sql("SELECT * FROM site_projects WHERE lower(custom_domain) = lower(?) LIMIT 1");
  const publicProjectsByAddress = sql("SELECT * FROM site_projects WHERE public_access = 1 AND release_id IS NOT NULL AND (address = ? OR id = ?)");
  const recordPageView = sql(`INSERT INTO site_page_views (workspace_id, site_id, day, path, views) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (workspace_id, site_id, day, path) DO UPDATE SET views = site_page_views.views + 1`);
  const pageViews = sql("SELECT day, path, views FROM site_page_views WHERE workspace_id = ? AND site_id = ? AND day >= ? ORDER BY day, path");
  const addProject = sql(`INSERT INTO site_projects (workspace_id, id, version, address, editors_publish, release_id, created_at, created_by, updated_at, updated_by, public_access, custom_domain, search_indexing, analytics_id, announcement_banner, unpublished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING`);
  const putProject = sql(`UPDATE site_projects SET version = ?, address = ?, editors_publish = ?, release_id = ?,
    created_at = ?, created_by = ?, updated_at = ?, updated_by = ?, public_access = ?, custom_domain = ?, search_indexing = ?, analytics_id = ?, announcement_banner = ?, unpublished_at = ?
    WHERE workspace_id = ? AND id = ? AND version = ?`);
  const removals = ["site_projects WHERE workspace_id = ? AND id = ?", "site_versions WHERE workspace_id = ? AND site_id = ?",
    "site_releases WHERE workspace_id = ? AND site_id = ?", "site_proposals WHERE workspace_id = ? AND site_id = ?", "site_page_views WHERE workspace_id = ? AND site_id = ?"].map((where) => sql(`DELETE FROM ${where}`));
  const version = sql("SELECT * FROM site_versions WHERE workspace_id = ? AND site_id = ? AND version = ?");
  const versions = sql("SELECT * FROM site_versions WHERE workspace_id = ? AND site_id = ? ORDER BY version DESC LIMIT ?");
  const addVersion = sql("INSERT INTO site_versions (workspace_id, site_id, version, files, settings, created_at, created_by, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const putBlob = sql("INSERT INTO site_blobs (workspace_id, hash, body, size) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, hash) DO NOTHING");
  const release = sql("SELECT * FROM site_releases WHERE workspace_id = ? AND id = ?");
  const releases = sql("SELECT * FROM site_releases WHERE workspace_id = ? AND site_id = ? ORDER BY number DESC");
  const addRelease = sql(`INSERT INTO site_releases (workspace_id, id, site_id, number, version, published_at, published_by, via, restored_from, media)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const proposal = sql("SELECT * FROM site_proposals WHERE workspace_id = ? AND id = ?");
  const proposals = sql("SELECT * FROM site_proposals WHERE workspace_id = ? AND site_id = ? ORDER BY created_at DESC, id DESC");
  const putProposal = sql(`INSERT INTO site_proposals (workspace_id, id, site_id, kind, content, note, proposed_by, via, state, created_at, decided_at, decided_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, content = excluded.content, note = excluded.note, state = excluded.state,
      decided_at = excluded.decided_at, decided_by = excluded.decided_by`);
  const home = sql("SELECT * FROM site_home WHERE workspace_id = ?");
  const addHome = sql(`INSERT INTO site_home (workspace_id, site_id, drive_id, name, logo, theme, navigation, version, designated_at, designated_by, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id) DO NOTHING`);
  const putHome = sql(`UPDATE site_home SET site_id = ?, drive_id = ?, name = ?, logo = ?, theme = ?, navigation = ?, version = ?,
    designated_at = ?, designated_by = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND version = ?`);
  return repositoryOf<SitesRepository>(database, {
    listForIndex(workspace, after, limit) {
      const rows = database.prepare("SELECT id FROM site_projects WHERE workspace_id=? AND id>? AND release_id IS NOT NULL ORDER BY id LIMIT ?").all(workspace, after, limit) as { id: string }[];
      return rows.map(row => row.id);
    },
    retainFile(workspace, holder, pin) {
      const matching = sql("SELECT 1 FROM file_contents WHERE workspace_id = ? AND file_id = ? AND kind = 'bytes' AND COALESCE(blob_key, file_id) = ?").get(workspace, pin.source, pin.key);
      if (!matching) return false;
      sql("INSERT INTO retained_file_blobs (workspace_id, holder_id, source_id, sha256, blob_key) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING").run(workspace, holder, pin.source, pin.hash, pin.key);
      return true;
    },
    retainedFile(workspace, holder, source, hash) {
      const row = sql("SELECT blob_key FROM retained_file_blobs WHERE workspace_id = ? AND holder_id = ? AND source_id = ? AND sha256 = ?").get(workspace, holder, source, hash) as { blob_key: string } | undefined;
      return row?.blob_key;
    },
    project: (workspace, id) => { const row = project.get(workspace, id) as ProjectRow | undefined; return row && projectRow(row); },
    projects: (workspace, ids) => (projects.all(workspace) as ProjectRow[]).map(projectRow).filter((entry) => !ids || ids.includes(entry.id)),
    projectAt: (workspace, address) => { const row = projectAt.get(workspace, address) as ProjectRow | undefined; return row && projectRow(row); },
    projectByDomain: (domain) => { const row = projectByDomain.get(domain.trim().toLowerCase()) as ProjectRow | undefined; return row && projectRow(row); },
    publicProjectsByAddress: (address) => (publicProjectsByAddress.all(address, address) as ProjectRow[]).map(projectRow),
    recordPageView: (workspace, site, day, path) => void recordPageView.run(workspace, site, day, path),
    pageViews: (workspace, site, sinceDay) => (pageViews.all(workspace, site, sinceDay) as { day: string; path: string; views: number }[])
      .map((row) => ({ day: row.day, path: row.path, views: Number(row.views) })),
    addProject: (entry) => addProject.run(...projectValues(entry)).changes > 0,
    putProject: (entry, expected) => {
      const [workspace, id, ...rest] = projectValues(entry);
      return putProject.run(...rest, workspace, id, expected).changes > 0;
    },
    removeProject: (workspace, id) => { for (const removal of removals) removal.run(workspace, id); },
    version: (workspace, site, number) => { const row = version.get(workspace, site, number) as VersionRow | undefined; return row && versionRow(row); },
    versions: (workspace, site, limit) => (versions.all(workspace, site, limit) as VersionRow[]).map(versionRow),
    addVersion: (entry) => void addVersion.run(...versionValues(entry)),
    blobs: (workspace, hashes) => {
      if (!hashes.length) return new Map();
      const rows = database.prepare(`SELECT hash, body FROM site_blobs WHERE workspace_id = ? AND hash IN (${hashes.map(() => "?").join(", ")})`)
        .all(workspace, ...hashes) as { hash: string; body: string }[];
      return new Map(rows.map((row) => [row.hash, row.body]));
    },
    putBlob: (workspace, hash, body, size) => void putBlob.run(workspace, hash, body, size),
    release: (workspace, id) => { const row = release.get(workspace, id) as ReleaseRow | undefined; return row && releaseRow(row); },
    releases: (workspace, site) => (releases.all(workspace, site) as ReleaseRow[]).map(releaseRow),
    addRelease: (entry) => void addRelease.run(...releaseValues(entry)),
    proposal: (workspace, id) => { const row = proposal.get(workspace, id) as ProposalRow | undefined; return row && proposalRow(row); },
    proposals: (workspace, site) => (proposals.all(workspace, site) as ProposalRow[]).map(proposalRow),
    putProposal: (entry) => void putProposal.run(...proposalValues(entry)),
    home: (workspace) => { const row = home.get(workspace) as HomeRow | undefined; return row && homeRow(row); },
    putHome: (entry, expected) => {
      if (expected === 0) return addHome.run(...homeValues(entry)).changes > 0;
      const [workspace, ...rest] = homeValues(entry);
      return putHome.run(...rest, workspace, expected).changes > 0;
    },
  }, { joins: true });
}
