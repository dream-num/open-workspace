import type { SitesRepository } from "@open-workspace/sites-server/repository";
import {
  projectRow, projectValues, proposalRow, proposalValues, releaseRow, releaseValues, versionRow, versionValues,
  type ProjectRow, type ProposalRow, type ReleaseRow, type VersionRow, bindingRow, bindingValues, submissionRow, type BindingRow, type SubmissionRow, homeRow, homeValues, type HomeRow,
} from "../schema/sites.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteSites(database: SqliteDatabase): SitesRepository {
  const sql = (text: string) => database.prepare(text);
  const project = sql("SELECT * FROM site_projects WHERE workspace_id = ? AND id = ?");
  const projects = sql("SELECT * FROM site_projects WHERE workspace_id = ? ORDER BY created_at, id");
  const projectAt = sql("SELECT * FROM site_projects WHERE workspace_id = ? AND address = ?");
  const addProject = sql(`INSERT INTO site_projects (workspace_id, id, version, address, editors_publish, release_id, created_at, created_by, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING`);
  const putProject = sql(`UPDATE site_projects SET version = ?, address = ?, editors_publish = ?, release_id = ?,
    created_at = ?, created_by = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND id = ? AND version = ?`);
  const removals = ["site_projects WHERE workspace_id = ? AND id = ?", "site_versions WHERE workspace_id = ? AND site_id = ?",
    "site_releases WHERE workspace_id = ? AND site_id = ?", "site_proposals WHERE workspace_id = ? AND site_id = ?"].map((where) => sql(`DELETE FROM ${where}`));
  const removeSubmissions = sql("DELETE FROM site_submissions WHERE workspace_id = ? AND binding_id IN (SELECT id FROM site_bindings WHERE workspace_id = ? AND site_id = ?)");
  const removeBindings = sql("DELETE FROM site_bindings WHERE workspace_id = ? AND site_id = ?");
  const version = sql("SELECT * FROM site_versions WHERE workspace_id = ? AND site_id = ? AND version = ?");
  const versions = sql("SELECT * FROM site_versions WHERE workspace_id = ? AND site_id = ? ORDER BY version DESC LIMIT ?");
  const addVersion = sql("INSERT INTO site_versions (workspace_id, site_id, version, files, settings, created_at, created_by, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const putBlob = sql("INSERT INTO site_blobs (workspace_id, hash, body, size) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, hash) DO NOTHING");
  const release = sql("SELECT * FROM site_releases WHERE workspace_id = ? AND id = ?");
  const releases = sql("SELECT * FROM site_releases WHERE workspace_id = ? AND site_id = ? ORDER BY number DESC");
  const addRelease = sql(`INSERT INTO site_releases (workspace_id, id, site_id, number, version, published_at, published_by, via, restored_from)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const proposal = sql("SELECT * FROM site_proposals WHERE workspace_id = ? AND id = ?");
  const proposals = sql("SELECT * FROM site_proposals WHERE workspace_id = ? AND site_id = ? ORDER BY created_at DESC, id DESC");
  const putProposal = sql(`INSERT INTO site_proposals (workspace_id, id, site_id, kind, content, note, proposed_by, via, state, created_at, decided_at, decided_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, content = excluded.content, note = excluded.note, state = excluded.state,
      decided_at = excluded.decided_at, decided_by = excluded.decided_by`);
  const bindings = sql("SELECT * FROM site_bindings WHERE workspace_id = ? AND site_id = ? ORDER BY created_at, id");
  const binding = sql("SELECT * FROM site_bindings WHERE workspace_id = ? AND id = ?");
  const putBinding = sql(`INSERT INTO site_bindings (workspace_id, id, site_id, name, source, sheet, target, direction, operations, allow_download, fields, created_at, created_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, source = excluded.source, sheet = excluded.sheet, target = excluded.target,
      direction = excluded.direction, operations = excluded.operations, allow_download = excluded.allow_download, fields = excluded.fields, updated_at = excluded.updated_at`);
  const removeBinding = [sql("DELETE FROM site_submissions WHERE workspace_id = ? AND binding_id = ?"), sql("DELETE FROM site_bindings WHERE workspace_id = ? AND id = ?")];
  const submission = sql("SELECT * FROM site_submissions WHERE workspace_id = ? AND binding_id = ? AND id = ?");
  const claim = sql("INSERT INTO site_submissions (workspace_id, binding_id, id, result, submitted_by, submitted_at) VALUES (?, ?, ?, NULL, ?, ?) ON CONFLICT DO NOTHING");
  const complete = sql("UPDATE site_submissions SET result = ? WHERE workspace_id = ? AND binding_id = ? AND id = ?");
  const releaseSubmission = sql("DELETE FROM site_submissions WHERE workspace_id = ? AND binding_id = ? AND id = ?");
  const home = sql("SELECT * FROM site_home WHERE workspace_id = ?");
  const addHome = sql(`INSERT INTO site_home (workspace_id, site_id, drive_id, name, logo, theme, navigation, version, changed_at, changed_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id) DO NOTHING`);
  const putHome = sql(`UPDATE site_home SET site_id = ?, drive_id = ?, name = ?, logo = ?, theme = ?, navigation = ?, version = ?, changed_at = ?, changed_by = ?
    WHERE workspace_id = ? AND version = ?`);
  const removeHome = sql("DELETE FROM site_home WHERE workspace_id = ?");
  return repositoryOf<SitesRepository>(database, {
    home: (workspace) => { const row = home.get(workspace) as HomeRow | undefined; return row && homeRow(row); },
    putHome: (entry, expected) => {
      if (expected === 0) return addHome.run(...homeValues(entry)).changes > 0;
      const [workspace, ...rest] = homeValues(entry);
      return putHome.run(...rest, workspace, expected).changes > 0;
    },
    removeHome: (workspace) => void removeHome.run(workspace),
    bindings: (workspace, site) => (bindings.all(workspace, site) as BindingRow[]).map(bindingRow),
    binding: (workspace, id) => { const row = binding.get(workspace, id) as BindingRow | undefined; return row && bindingRow(row); },
    putBinding: (entry) => void putBinding.run(...bindingValues(entry)),
    removeBinding: (workspace, id) => { for (const removal of removeBinding) removal.run(workspace, id); },
    submission: (workspace, bindingId, id) => { const row = submission.get(workspace, bindingId, id) as SubmissionRow | undefined; return row && submissionRow(row); },
    claimSubmission: (entry) => claim.run(entry.workspace, entry.binding, entry.id, entry.submittedBy, entry.submittedAt).changes > 0,
    completeSubmission: (workspace, bindingId, id, result) => void complete.run(JSON.stringify(result), workspace, bindingId, id),
    releaseSubmission: (workspace, bindingId, id) => void releaseSubmission.run(workspace, bindingId, id),
    project: (workspace, id) => { const row = project.get(workspace, id) as ProjectRow | undefined; return row && projectRow(row); },
    projects: (workspace, ids) => (projects.all(workspace) as ProjectRow[]).map(projectRow).filter((entry) => !ids || ids.includes(entry.id)),
    projectAt: (workspace, address) => { const row = projectAt.get(workspace, address) as ProjectRow | undefined; return row && projectRow(row); },
    addProject: (entry) => addProject.run(...projectValues(entry)).changes > 0,
    putProject: (entry, expected) => {
      const [workspace, id, ...rest] = projectValues(entry);
      return putProject.run(...rest, workspace, id, expected).changes > 0;
    },
    removeProject: (workspace, id) => {
      for (const removal of removals) removal.run(workspace, id);
      removeSubmissions.run(workspace, workspace, id);
      removeBindings.run(workspace, id);
    },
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
  });
}
