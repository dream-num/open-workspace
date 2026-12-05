import type { SiteAnnouncementBanner, SiteFile, SitePerson } from "@open-workspace/sites-contracts";
import type { SiteSettings, StoredHome, StoredProject, StoredProposal, StoredRelease, StoredVersion } from "@open-workspace/sites-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The sites module's tables (modules/sites, S1): a Site's draft and settings, the versions of its draft, the bytes of
 * its files kept once by their hash, its releases and what agents propose. A Site's entry in the catalog is Drive's.
 * Bytes are base64 text and lists are JSON text in both databases; no bound data is kept here.
 */

const tables = (big: string) => `
  CREATE TABLE site_projects (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    address TEXT,
    editors_publish INTEGER NOT NULL,
    release_id TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX site_projects_address ON site_projects (workspace_id, address);
  CREATE TABLE site_versions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    site_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    files TEXT NOT NULL,
    settings TEXT NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    via TEXT,
    PRIMARY KEY (workspace_id, site_id, version)
  );
  CREATE TABLE site_blobs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    hash TEXT NOT NULL,
    body TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, hash)
  );
  CREATE TABLE site_releases (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    version INTEGER NOT NULL,
    published_at ${big} NOT NULL,
    published_by TEXT NOT NULL,
    via TEXT,
    restored_from TEXT,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, site_id, number)
  );
  CREATE TABLE site_proposals (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    note TEXT,
    proposed_by TEXT NOT NULL,
    via TEXT,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    decided_at ${big},
    decided_by TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX site_proposals_site ON site_proposals (workspace_id, site_id, created_at);
`;

const releaseMedia = "ALTER TABLE site_releases ADD COLUMN media TEXT";
// The company home (S4): one row for an organization, which Site it designated and how the workspace draws it. Its
// audience and publishers are grants on the Site, and whether people land on it is a setting.
const home = (big: string) => `
  CREATE TABLE site_home (
    workspace_id TEXT NOT NULL PRIMARY KEY REFERENCES workspaces (id),
    site_id TEXT NOT NULL,
    drive_id TEXT,
    name TEXT NOT NULL,
    logo TEXT,
    theme TEXT NOT NULL,
    navigation TEXT NOT NULL,
    version INTEGER NOT NULL,
    designated_at ${big} NOT NULL,
    designated_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL
  );
`;
const publicPublishingAndAnalytics = (big: string) => `
  ALTER TABLE site_projects ADD COLUMN public_access INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE site_projects ADD COLUMN custom_domain TEXT;
  ALTER TABLE site_projects ADD COLUMN search_indexing INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE site_projects ADD COLUMN analytics_id TEXT;
  ALTER TABLE site_projects ADD COLUMN announcement_banner TEXT;
  ALTER TABLE site_projects ADD COLUMN unpublished_at ${big};
  CREATE UNIQUE INDEX site_projects_custom_domain ON site_projects (custom_domain) WHERE custom_domain IS NOT NULL;
  CREATE TABLE site_page_views (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    site_id TEXT NOT NULL,
    day TEXT NOT NULL,
    path TEXT NOT NULL,
    views INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, site_id, day, path)
  );
  CREATE INDEX site_page_views_site ON site_page_views (workspace_id, site_id, day);
`;
export const sitesMigrations: Migration[] = [
  { id: 80, name: "the Sites' drafts, versions, files, releases and proposals", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 84, name: "the Drive media revisions published with each Site release", sqlite: releaseMedia, postgres: releaseMedia },
  { id: 85, name: "the organization's company home", sqlite: home("INTEGER"), postgres: home("BIGINT") },
  { id: 577, name: "sites anonymous public publishing, custom domains, announcement banners and page view analytics", sqlite: publicPublishingAndAnalytics("INTEGER"), postgres: publicPublishingAndAnalytics("BIGINT") },
];

const json = (value: unknown) => value === null || value === undefined ? null : JSON.stringify(value);
const parsed = <T>(value: string | null): T | null => value === null ? null : JSON.parse(value) as T;

export interface ProjectRow {
  workspace_id: string; id: string; version: number; address: string | null;
  editors_publish: number | boolean; release_id: string | null; created_at: number | string; created_by: string; updated_at: number | string; updated_by: string;
  public_access?: number | boolean | null; custom_domain?: string | null; search_indexing?: number | boolean | null;
  analytics_id?: string | null; announcement_banner?: string | null; unpublished_at?: number | string | null;
}
/** In the order of the table's columns. */
export const projectValues = (entry: StoredProject) => [
  entry.workspace, entry.id, entry.version, entry.address, entry.editorsPublish ? 1 : 0,
  entry.release, entry.createdAt, JSON.stringify(entry.createdBy), entry.updatedAt, JSON.stringify(entry.updatedBy),
  entry.publicAccess ? 1 : 0, entry.customDomain ?? null, entry.searchIndexing ? 1 : 0,
  entry.analyticsId ?? null, json(entry.announcementBanner), entry.unpublishedAt ?? null,
];
export const projectRow = (row: ProjectRow): StoredProject => ({
  workspace: row.workspace_id, id: row.id, version: Number(row.version), address: row.address, editorsPublish: Boolean(Number(row.editors_publish)), release: row.release_id,
  createdAt: Number(row.created_at), createdBy: JSON.parse(row.created_by) as SitePerson, updatedAt: Number(row.updated_at), updatedBy: JSON.parse(row.updated_by) as SitePerson,
  publicAccess: Boolean(Number(row.public_access ?? 0)),
  customDomain: row.custom_domain ?? null,
  searchIndexing: Boolean(Number(row.search_indexing ?? 0)),
  analyticsId: row.analytics_id ?? null,
  announcementBanner: parsed<SiteAnnouncementBanner>(row.announcement_banner ?? null),
  unpublishedAt: row.unpublished_at === null || row.unpublished_at === undefined ? null : Number(row.unpublished_at),
});

export interface VersionRow { workspace_id: string; site_id: string; version: number; files: string; settings: string; created_at: number | string; created_by: string; via: string | null }
export const versionValues = (entry: StoredVersion) => [
  entry.workspace, entry.site, entry.version, JSON.stringify(entry.files), JSON.stringify(entry.settings), entry.createdAt, JSON.stringify(entry.createdBy), entry.via,
];
export const versionRow = (row: VersionRow): StoredVersion => ({
  workspace: row.workspace_id, site: row.site_id, version: Number(row.version), files: JSON.parse(row.files) as SiteFile[], settings: JSON.parse(row.settings) as SiteSettings,
  createdAt: Number(row.created_at), createdBy: JSON.parse(row.created_by) as SitePerson, via: row.via,
});

export interface ReleaseRow {
  workspace_id: string; id: string; site_id: string; number: number; version: number; published_at: number | string; published_by: string;
  via: string | null; restored_from: string | null; media: string | null;
}
export const releaseValues = (entry: StoredRelease) => [
  entry.workspace, entry.id, entry.site, entry.number, entry.version, entry.publishedAt, JSON.stringify(entry.publishedBy), entry.via, entry.restoredFrom, json(entry.media),
];
export const releaseRow = (row: ReleaseRow): StoredRelease => ({
  workspace: row.workspace_id, id: row.id, site: row.site_id, number: Number(row.number), version: Number(row.version),
  publishedAt: Number(row.published_at), publishedBy: JSON.parse(row.published_by) as SitePerson, via: row.via, restoredFrom: row.restored_from,
  ...(row.media ? { media: JSON.parse(row.media) as SiteFile[] } : {}),
});

export interface ProposalRow {
  workspace_id: string; id: string; site_id: string; kind: string; content: string; note: string | null; proposed_by: string; via: string | null;
  state: string; created_at: number | string; decided_at: number | string | null; decided_by: string | null;
}
export const proposalValues = (entry: StoredProposal) => [
  entry.workspace, entry.id, entry.site, entry.kind, JSON.stringify(entry.content), entry.note, JSON.stringify(entry.proposedBy), entry.via,
  entry.state, entry.createdAt, entry.decidedAt, json(entry.decidedBy),
];
export const proposalRow = (row: ProposalRow): StoredProposal => ({
  workspace: row.workspace_id, id: row.id, site: row.site_id, kind: row.kind, content: JSON.parse(row.content) as Record<string, unknown>, note: row.note,
  proposedBy: JSON.parse(row.proposed_by) as SitePerson, via: row.via, state: row.state as StoredProposal["state"], createdAt: Number(row.created_at),
  decidedAt: row.decided_at === null ? null : Number(row.decided_at), decidedBy: parsed<SitePerson>(row.decided_by),
});

export interface HomeRow {
  workspace_id: string; site_id: string; drive_id: string | null; name: string; logo: string | null; theme: string; navigation: string; version: number;
  designated_at: number | string; designated_by: string; updated_at: number | string; updated_by: string;
}
/** In the order of the table's columns. */
export const homeValues = (entry: StoredHome) => [
  entry.workspace, entry.site, entry.drive, entry.name, json(entry.logo), JSON.stringify(entry.theme), JSON.stringify(entry.navigation), entry.version,
  entry.designatedAt, JSON.stringify(entry.designatedBy), entry.updatedAt, JSON.stringify(entry.updatedBy),
];
export const homeRow = (row: HomeRow): StoredHome => ({
  workspace: row.workspace_id, site: row.site_id, drive: row.drive_id, name: row.name, logo: parsed<StoredHome["logo"] & object>(row.logo),
  theme: JSON.parse(row.theme) as StoredHome["theme"], navigation: JSON.parse(row.navigation) as StoredHome["navigation"], version: Number(row.version),
  designatedAt: Number(row.designated_at), designatedBy: JSON.parse(row.designated_by) as SitePerson,
  updatedAt: Number(row.updated_at), updatedBy: JSON.parse(row.updated_by) as SitePerson,
});
