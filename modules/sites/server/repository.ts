import type { DataBinding, HomeTheme, SiteAnnouncementBanner, SiteFile, SiteLanguages, SiteNavigationItem, SitePerson, SiteTheme } from "@open-workspace/sites-contracts";

/**
 * A version's theme, navigation and logo: `null` theme is the default one. And its bindings to sheets (S2), absent for
 * none: what each points at and which fields it has, never data. They are part of the version, so a release fixes them
 * with its pages (SITE-11). And its languages (G8), absent where it declares none.
 */
export interface SiteSettings { theme: SiteTheme | null; navigation: SiteNavigationItem[]; logo: string | null; bindings?: DataBinding[]; languages?: SiteLanguages }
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
  /** Whether the published release is viewable anonymously without signing in (BP38). */
  publicAccess?: boolean;
  /** Optional custom hostname mapped to this published site (BP38). */
  customDomain?: string | null;
  /** Whether public search engines are allowed to index this public site (BP38). */
  searchIndexing?: boolean;
  /** Optional external analytics measurement id (BP38). */
  analyticsId?: string | null;
  /** Optional announcement banner shown above the published site (BP38). */
  announcementBanner?: SiteAnnouncementBanner | null;
  /** Timestamp when the site was last unpublished (BP38). */
  unpublishedAt?: number | null;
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
  /** The exact Drive media revisions selected for this release. */
  media?: SiteFile[];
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

export interface RetainedFile { source: string; hash: string; key: string }

/** The company home of an organization (docs/design/sites.md, section 3): which Site it is and how the workspace draws it. */
export interface StoredHome {
  workspace: string;
  site: string;
  /** The team Drive designating moved the Site into, kept so that another Site designated later goes into the same one. */
  drive: string | null;
  name: string;
  /** The logo's bytes are kept among the Sites' bytes, by their hash. */
  logo: { hash: string; type: string; size: number } | null;
  theme: HomeTheme;
  navigation: SiteNavigationItem[];
  /** 1 when first designated, then one more for each change. */
  version: number;
  designatedAt: number;
  designatedBy: SitePerson;
  updatedAt: number;
  updatedBy: SitePerson;
}

export interface SitesRepository {
  listForIndex(workspace: string, after: string, limit: number): Promise<string[]>;
  /** Retains a Drive revision while its source descriptor still matches the active Drive content. */
  retainFile(workspace: string, holder: string, pin: RetainedFile): Promise<boolean>;
  retainedFile(workspace: string, holder: string, source: string, hash: string): Promise<string | undefined>;
  project(workspace: string, id: string): Promise<StoredProject | undefined>;
  /** The Sites of an organization, or those among `ids`. */
  projects(workspace: string, ids?: string[]): Promise<StoredProject[]>;
  /** The Site whose published address has this name. */
  projectAt(workspace: string, address: string): Promise<StoredProject | undefined>;
  /** The Site whose custom domain matches this normalized hostname across the deployment (BP38). */
  projectByDomain(domain: string): Promise<StoredProject | undefined>;
  /** Publicly accessible published Sites matching this address or id across workspaces (BP38). */
  publicProjectsByAddress(address: string): Promise<StoredProject[]>;
  /** Records a privacy-safe daily page view for a Site (BP38). */
  recordPageView(workspace: string, site: string, day: string, path: string): Promise<void>;
  /** Reads daily page view aggregates for a Site from `sinceDay` inclusive (YYYY-MM-DD, BP38). */
  pageViews(workspace: string, site: string, sinceDay: string): Promise<{ day: string; path: string; views: number }[]>;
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
  /** The organization's company home, when it designated one. An organization has at most one. */
  home(workspace: string): Promise<StoredHome | undefined>;
  /**
   * Stores the company home as given, when it is still at `expectedVersion`, 0 for an organization that has none
   * yet: answers whether it was.
   */
  putHome(home: StoredHome, expectedVersion: number): Promise<boolean>;
  atomically<T>(change: (store: SitesRepository) => Promise<T>): Promise<T>;
}

export const SITES_REPOSITORY = token<SitesRepository>("sites.repository", "the Sites' drafts, versions, releases and proposals, and the company home");
