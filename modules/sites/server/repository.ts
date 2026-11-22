import type { BindingField, SiteFile, SiteNavigationItem, SitePerson, SiteTheme } from "@open-workspace/sites-contracts";

/** A version's theme, navigation and logo: `null` theme is the default one. */
export interface SiteSettings { theme: SiteTheme | null; navigation: SiteNavigationItem[]; logo: string | null }
import { token } from "@open-workspace/server-core/module";

/*
 * What the sites module keeps (docs/design/sites.md, sections 1 and 2), each row with its organization. A Site's entry
 * in the catalog, its name, folder, owner and sharing, is Drive's; this is its source: the draft's versions, each a
 * list of files whose bytes are kept once by their hash, the releases, and what agents propose. Nothing here is a
 * credential, and no bound data is ever kept here (SITE-07).
 */

export interface StoredProject {
  workspace: string;
  /** The Site's id, which is its Drive file's id. */
  id: string;
  /** The draft's version: 0 before anything was written, then one more for each change. */
  version: number;
  address: string | null;
  editorsPublish: boolean;
  /** The release its address serves. */
  release: string | null;
  createdAt: number;
  createdBy: SitePerson;
  updatedAt: number;
  updatedBy: SitePerson;
}

export interface StoredVersion {
  workspace: string;
  site: string;
  version: number;
  files: SiteFile[];
  /** How the Workspace draws it, part of the source a release fixes. */
  settings: SiteSettings;
  createdAt: number;
  createdBy: SitePerson;
  /** The app that sent it, by name, when an app did. */
  via: string | null;
}

export interface StoredRelease {
  workspace: string;
  id: string;
  site: string;
  number: number;
  version: number;
  publishedAt: number;
  publishedBy: SitePerson;
  via: string | null;
  restoredFrom: string | null;
}

export interface StoredProposal {
  workspace: string;
  id: string;
  site: string;
  kind: string;
  content: Record<string, unknown>;
  note: string | null;
  proposedBy: SitePerson;
  via: string | null;
  state: "open" | "accepted" | "rejected";
  createdAt: number;
  decidedAt: number | null;
  decidedBy: SitePerson | null;
}

export interface StoredBinding {
  workspace: string;
  id: string;
  site: string;
  name: string;
  source: string;
  sheet: string;
  target: { name: { id: string } } | { table: { id: string } };
  direction: "read" | "readwrite";
  operations: string[];
  allowDownload: boolean;
  fields: BindingField[];
  createdAt: number;
  createdBy: SitePerson;
  updatedAt: number;
}

/** A form's submission, kept by the id the page made, so that a retry answers with the same record (SAT-16). */
export interface StoredSubmission {
  workspace: string;
  binding: string;
  id: string;
  /** `null` while the record is being added. */
  result: Record<string, unknown> | null;
  submittedBy: string;
  submittedAt: number;
}

/**
 * An organization's company home (SITE-12): which Site, the team Drive that holds it, and what the workspace draws
 * around it, its name, logo, theme and navigation. Who sees it and who publishes it are grants on the Site.
 */
export interface StoredHome {
  workspace: string;
  site: string;
  /** The team Drive the Site was moved into when it was designated. */
  drive: string | null;
  name: string;
  /** A picture, as its media type and its bytes in base64. */
  logo: { type: string; data: string } | null;
  theme: { primary: string; surface?: string } | null;
  navigation: SiteNavigationItem[];
  version: number;
  changedAt: number;
  changedBy: SitePerson;
}

export interface SitesRepository {
  project(workspace: string, id: string): Promise<StoredProject | undefined>;
  /** The Sites of an organization, or those among `ids`. */
  projects(workspace: string, ids?: string[]): Promise<StoredProject[]>;
  /** The Site whose published address has this name. */
  projectAt(workspace: string, address: string): Promise<StoredProject | undefined>;
  /** Adds a Site. Refuses one that is there already, which a second start of the same Site meets. */
  addProject(project: StoredProject): Promise<boolean>;
  /**
   * Stores a Site's fields as given, when its draft is still at `expectedVersion`: answers whether it was. A change of
   * the draft and a change of its settings both name the version they read.
   */
  putProject(project: StoredProject, expectedVersion: number): Promise<boolean>;
  removeProject(workspace: string, id: string): Promise<void>;
  version(workspace: string, site: string, version: number): Promise<StoredVersion | undefined>;
  /** Newest first. */
  versions(workspace: string, site: string, limit: number): Promise<StoredVersion[]>;
  addVersion(version: StoredVersion): Promise<void>;
  /** The bytes of these hashes that are kept, in base64. */
  blobs(workspace: string, hashes: string[]): Promise<Map<string, string>>;
  /** Keeps bytes under their hash; bytes kept already stay as they are. */
  putBlob(workspace: string, hash: string, base64: string, size: number): Promise<void>;
  release(workspace: string, id: string): Promise<StoredRelease | undefined>;
  /** Newest first. */
  releases(workspace: string, site: string): Promise<StoredRelease[]>;
  addRelease(release: StoredRelease): Promise<void>;
  proposal(workspace: string, id: string): Promise<StoredProposal | undefined>;
  /** Newest first. */
  proposals(workspace: string, site: string): Promise<StoredProposal[]>;
  putProposal(proposal: StoredProposal): Promise<void>;
  bindings(workspace: string, site: string): Promise<StoredBinding[]>;
  binding(workspace: string, id: string): Promise<StoredBinding | undefined>;
  /** Adds or replaces a binding. Two bindings of one Site never share a name. */
  putBinding(binding: StoredBinding): Promise<void>;
  removeBinding(workspace: string, id: string): Promise<void>;
  submission(workspace: string, binding: string, id: string): Promise<StoredSubmission | undefined>;
  /** Claims a submission's id before its record is added: false when it was claimed already. */
  claimSubmission(submission: StoredSubmission): Promise<boolean>;
  completeSubmission(workspace: string, binding: string, id: string, result: Record<string, unknown>): Promise<void>;
  /** Lets a submission's id go again after adding its record failed. */
  releaseSubmission(workspace: string, binding: string, id: string): Promise<void>;
  home(workspace: string): Promise<StoredHome | undefined>;
  /** Stores the company home when it is still at `expectedVersion`, 0 for none: answers whether it was. */
  putHome(home: StoredHome, expectedVersion: number): Promise<boolean>;
  removeHome(workspace: string): Promise<void>;
  atomically<T>(change: (store: SitesRepository) => Promise<T>): Promise<T>;
}

export const SITES_REPOSITORY = token<SitesRepository>("sites.repository", "the Sites' drafts, versions, releases, proposals and bindings");
