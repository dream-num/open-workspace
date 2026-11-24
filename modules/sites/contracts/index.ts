import { routes } from "@open-workspace/core/api";
import type { ResourceRef } from "@open-workspace/core/resource";

/*
 * Sites (docs/design/sites.md): pages an agent or a person writes as HTML, kept as a draft with versions, previewed and
 * published as releases, served from an origin of their own. What the page and the server both need is here: the
 * shapes the capabilities answer with, the addresses, the rules for a file's path and the frame's bridge. The
 * capabilities themselves, their schemas and the tables are the sites module's.
 */

/**
 * A Site is a file of Drive's catalog of this kind, so that it is listed, shared, moved, put in Trash and handed over
 * as any file is (DRV-05). Its draft's editors are the file's editors. Its source stays in the sites module.
 */
export const SITE_KIND = "site";

/**
 * The resource of a Site's published site, as authorization knows it, by the Site's id: a viewer sees the published
 * site, an editor publishes and restores releases, a manager decides who does both. Whoever manages the draft manages
 * this too; an editor of the draft is a viewer here, and a publisher where the Site lets its editors publish.
 */
export const PUBLISHED_SITE = "sites.site";

/** A file of a Site's source, as a version lists it. Its bytes are kept once, by their hash. */
export interface SiteFile {
  path: string;
  size: number;
  /** Its media type, from its extension. */
  type: string;
  /** SHA-256 of its bytes, in hex. */
  hash: string;
  /** The Drive source, for an editor managing the reference. */
  driveFile?: string;
}

/** A file as a person or a program sends it. Media references a Drive file. Inline text is UTF-8 and other inline bytes use base64. */
export type SiteFileInput = { path: string; content: string; encoding?: "utf8" | "base64"; driveFile?: never }
  | { path: string; driveFile: string; sha256?: string; content?: never; encoding?: never };

/** The colors and the font a Site is drawn in, handed to its pages as CSS custom properties through the bridge. */
export interface SiteTheme {
  /** The theme it starts from: one of `siteThemes`, by name. */
  name: string;
  primary: string;
  surface: string;
  text: string;
  font: string;
}

/**
 * The themes the Themes panel offers, by the names Google Sites gives its own. Their colors are this workspace's: Google's
 * are not measured (docs/ui/sites.md).
 */
export const siteThemes: readonly SiteTheme[] = [
  { name: "Simple", primary: "#1a73e8", surface: "#ffffff", text: "#202124", font: "\"Google Sans\", Roboto, Arial, sans-serif" },
  { name: "Aristotle", primary: "#0b8043", surface: "#ffffff", text: "#1e1e1e", font: "Georgia, \"Times New Roman\", serif" },
  { name: "Diplomat", primary: "#174ea6", surface: "#f8f9fa", text: "#202124", font: "\"Playfair Display\", Georgia, serif" },
  { name: "Vision", primary: "#c5221f", surface: "#ffffff", text: "#1f1f1f", font: "\"Google Sans\", Roboto, Arial, sans-serif" },
  { name: "Level", primary: "#e37400", surface: "#fffbf5", text: "#3c2a00", font: "\"Roboto Slab\", Georgia, serif" },
  { name: "Impression", primary: "#7b1fa2", surface: "#faf5ff", text: "#2a1033", font: "\"Google Sans\", Roboto, Arial, sans-serif" },
];
export const defaultTheme: SiteTheme = siteThemes[0];

/** Where an item of a Site's navigation leads: one of its pages, a resource of the workspace or an outside address. */
export type NavigationTarget = { page: string } | { resource: ResourceRef } | { url: string };
export interface SiteNavigationItem { label: string; target: NavigationTarget }

/** Someone, as a Site's history names them. */
export interface SitePerson { id: string; name: string }

/** A version of the draft: what it holds, who made it and through which app. */
export interface SiteVersion {
  version: number;
  createdAt: number;
  createdBy: SitePerson;
  /** The app that sent it for the person, when an app did. */
  via?: string;
  files: number;
  size: number;
}

/** A published version: the exact source of a draft version, now or once served at the Site's address. */
export interface SiteRelease {
  id: string;
  site: string;
  /** 1 for the first release, and one more for each after it, a restore included. */
  number: number;
  /** The draft version it publishes. */
  version: number;
  publishedAt: number;
  publishedBy: SitePerson;
  /** The app that published it for the person, when an app did. */
  via?: string;
  /** The release this one published again, when it is a restore. */
  restoredFrom?: string;
  /** `live`: the source is fixed and its bound data is read as it is, under the permissions of the moment (SITE-11). */
  mode: "live";
}

/** What the caller may do with a Site, worked out on the server. A client never works it out itself. */
export interface SiteAccess {
  /** Change its pages and source, and see its previews. */
  canEdit: boolean;
  /** Publish a draft version and restore a release. */
  canPublish: boolean;
  /** See the published site. */
  canView: boolean;
  /** Add people who see the published site. */
  canShare: boolean;
  /** Change who sees and who publishes, and the Site's settings. */
  canManage: boolean;
}

export interface SiteProject {
  id: string;
  name: string;
  /** The name of its published address, `/s/<address>`, once it has one. */
  address: string | null;
  /** The draft's version. A change names the version it is based on. */
  version: number;
  files: SiteFile[];
  theme: SiteTheme;
  navigation: SiteNavigationItem[];
  /** The path of the logo among its files, or an address. */
  logo: string | null;
  /** Whether the draft's editors may publish (Google Sites' "Editors can publish"). Off unless its managers turn it on. */
  editorsPublish: boolean;
  /** The release its address serves, or `null` before it is published. */
  published: SiteRelease | null;
  updatedAt: number;
  updatedBy: SitePerson;
  access: SiteAccess;
  /** The team Drive it is in, when it is in one. */
  driveId?: string;
}

export const proposalKinds = ["branding", "navigation", "binding"] as const;
export type ProposalKind = (typeof proposalKinds)[number];

/** Something an agent suggests for a Site, kept with the draft until someone who may make the change accepts it. */
export interface SiteProposal {
  id: string;
  site: string;
  kind: ProposalKind;
  /** Branding: `{ name?, logo?, theme? }`. Navigation: `{ items }`. Binding: what `sites.binding.create` takes, without data. */
  content: Record<string, unknown>;
  /** Why, in the proposer's words. */
  note?: string;
  proposedBy: SitePerson;
  via?: string;
  state: "open" | "accepted" | "rejected";
  createdAt: number;
  decidedAt?: number;
  decidedBy?: SitePerson;
}

/** The page of a Site that opens when nothing else is named. */
export const HOME_PAGE = "index.html";

/** The folder of a Site's origin that belongs to the workspace: no file of a Site's own is kept there. */
export const RESERVED_FOLDER = "_workspace";

const PATH = /^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;

/** What is wrong with a file's path in a Site, or `undefined` when it is a path a Site may hold. */
export function sitePathProblem(path: string): string | undefined {
  if (!path) return "A file needs a path, such as index.html or images/logo.png.";
  if (path.length > 200) return `${path.slice(0, 40)}… is longer than 200 characters.`;
  if (path.startsWith("/")) return `${path} starts with /. Paths are relative to the Site, such as index.html.`;
  if (!PATH.test(path)) return `${path} is not a path a Site can hold: use letters, digits, . _ ~ - and / between folders.`;
  if (path.split("/").some((part) => part === "." || part === "..")) return `${path} names . or .. as a folder.`;
  if (path === RESERVED_FOLDER || path.startsWith(`${RESERVED_FOLDER}/`)) return `${RESERVED_FOLDER}/ is the workspace's own folder on a Site's origin.`;
  return undefined;
}

/** The name of a published address: lower-case letters, digits and hyphens, as Google Sites' web addresses are. */
export const ADDRESS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What is wrong with an address's name, or `undefined`. A Site's own id is never a name, so that the two never clash. */
export function addressProblem(name: string): string | undefined {
  if (!ADDRESS_NAME.test(name)) return "A web address is 1 to 63 lower-case letters, digits and hyphens, and does not start or end with a hyphen.";
  if (UUID.test(name)) return "That web address looks like a Site's id. Choose a name.";
  return undefined;
}

const types: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", json: "application/json", txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", wav: "audio/wav",
  mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf", xml: "application/xml", csv: "text/csv; charset=utf-8", map: "application/json",
};
/** The media type a Site's file is served with, by its extension. */
export function siteFileType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return Object.hasOwn(types, extension) ? types[extension] : "application/octet-stream";
}
/** The files a Site's pages are: what Pages lists and the frame opens. */
export const isPage = (path: string) => /\.html?$/i.test(path);

/**
 * The page's own addresses for Sites. A link people share is the workspace's: opening it signs them in first, and the
 * page then shows the Site in a frame from its own origin.
 */
export const sitesAddresses = {
  home: "#/sites",
  /** The published site, by its id or its address's name, at one of its pages. */
  view: (site: string, page?: string) => `#/sites/view/${site}${page ? `/${page}` : ""}`,
  /** A draft version, for the people who may edit or publish the Site. */
  preview: (site: string, version: number) => `#/sites/preview/${site}/${version}`,
  /** The published address, a path of the workspace's origin that leads to `view`. */
  published: (name: string) => `/s/${name}`,
};

/** The paths of a Site's origin. Every one but the bridge's script carries a ticket that names the visitor and what they see. */
export const originPaths = {
  frame: (ticket: string, path = "") => `/t/${ticket}/${path}`,
  bridge: `/${RESERVED_FOLDER}/bridge.js`,
};

/** The workspace address that an authorized navigation resource opens. */
export function siteResourceAddress(resource: ResourceRef): string | undefined {
  if (resource.type === "drive.file") return routes.fileLink(encodeURIComponent(resource.id));
  if (resource.type === PUBLISHED_SITE) return `/${sitesAddresses.view(resource.id)}`;
  return undefined;
}

/**
 * The bridge between a Site's page in its frame and the workspace's page around it (SITE-10, SAT-12). The page posts a
 * request to its parent; the workspace's page answers only a frame it made, from the Site's origin, for the Site and
 * the release it opened there, and only the actions below, each of which the server checks again as the visitor.
 */
export const BRIDGE = "open-workspace.sites/1";
export const bridgeActions = ["site.info"] as const;
export type BridgeAction = (typeof bridgeActions)[number];

export const siteEventTypes = [
  "sites.project.updated", "sites.release.published", "sites.release.restored", "sites.proposal.created", "sites.proposal.decided",
] as const;
/** What changes about the company home: which Site it is, and how the workspace draws it and for whom. */
export const homeEventTypes = ["sites.home.designated", "sites.home.updated"] as const;
/** What changes what the company home's page shows: the company home itself, and a release of its Site. */
export const companyHomeEvents = [...homeEventTypes, "sites.release.published", "sites.release.restored"] as const;

export interface BridgeRequest {
  /** Encrypted launch ticket bound to this opaque frame and its viewer. */
  ticket: string;
  bridge: typeof BRIDGE;
  /** The page's own id for the request, which the answer repeats. */
  id: string;
  action: string;
  /** The Site the page says it is, which must be the one its frame shows. */
  site: string;
  input?: unknown;
}

export interface BridgeAnswer {
  bridge: typeof BRIDGE;
  id: string;
  ok: boolean;
  output?: unknown;
  error?: { code: string; message: string };
}

/** What a Site's page learns of itself through the bridge: never a credential, never who the visitor is beyond a name. */
export interface SiteInfo {
  site: string;
  name: string;
  /** The release shown, or `null` for a preview of the draft. */
  release: number | null;
  version: number;
  theme: SiteTheme;
  navigation: SiteNavigationItem[];
  logo: string | null;
  /** When the Site is the company home: its name, colors and logo as Admin keeps them, for its pages to match. */
  home?: { name: string; theme: HomeTheme; logo: string | null };
}

/** The theme as the CSS custom properties a Site's pages read. */
export const themeProperties = (theme: SiteTheme): Record<string, string> => ({
  "--ow-site-primary": theme.primary, "--ow-site-surface": theme.surface, "--ow-site-text": theme.text, "--ow-site-font": theme.font,
});

/*
 * The company home (docs/design/sites.md, section 3; SITE-12): one Site an organization's administrators designate as
 * its official home. It belongs to the organization, the workspace draws its header and navigation from what Admin
 * keeps, and its published release is the page below them.
 */

/** The company home's address in the page, the same whichever Site is designated. `/company` on the server leads to it. */
export const COMPANY_HOME = "#/company";
export const COMPANY_HOME_PATH = "/company";

/** The colors the workspace draws the company home's header in, also handed to its pages. */
export interface HomeTheme {
  primary: string;
  /** The header's background. Left out, the workspace's own surface. */
  surface?: string;
}

/** Someone the company home is for, or who publishes it: a person, a group, or every member of the organization. */
export type HomeSubject = { kind: "user" | "group"; id: string; name?: string } | { kind: "members" };

/** The company home as a member of its audience sees it: what the workspace draws around the published release. */
export interface CompanyHome {
  /** The Site whose release is shown. */
  site: string;
  name: string;
  /** The logo as a `data:` address of an image, or `null`. */
  logo: string | null;
  theme: HomeTheme;
  /** The items the caller can open: one that points to a resource they cannot open is left out. */
  navigation: SiteNavigationItem[];
  /** The release shown, or `null` while nothing is published. */
  release: number | null;
  /** Whether people in the audience start here after signing in (`sites.home.landing`). */
  landing: boolean;
  /** The workspace's address for it. */
  url: string;
}

/**
 * Whether there is a company home for the caller to open, for the launcher and for where a person starts: an answer
 * and never a refusal, so that asking it leaves nothing in the audit log.
 */
export interface CompanyHomeEntry {
  /** The caller is in the audience of a company home whose Site is there. */
  open: boolean;
  /** It has a published release to show. */
  published: boolean;
  /** People in the audience start on it after signing in (`sites.home.landing`). */
  landing: boolean;
}

/** The company home as its administrators set it in Admin › Sites. */
export interface CompanyHomeSettings {
  site: string;
  /** The Site's own name in Drive, and whether it can still be found there. */
  siteName: string;
  available: boolean;
  /** The team Drive that holds the Site, which is how the organization owns it. */
  drive: { id: string; name: string } | null;
  name: string;
  logo: string | null;
  theme: HomeTheme;
  navigation: SiteNavigationItem[];
  audience: HomeSubject[];
  publishers: HomeSubject[];
  landing: boolean;
  /** The largest logo the organization takes, in bytes (`sites.home.logoKilobytes`). */
  logoBytes: number;
  release: SiteRelease | null;
  /** One more for each change of the name, logo, theme or navigation; a change names the one it read. */
  version: number;
  designatedAt: number;
  designatedBy: SitePerson;
  updatedAt: number;
  updatedBy: SitePerson;
  url: string;
}

/**
 * The largest logo unless the organization's administrators set another (`sites.home.logoKilobytes`), in kilobytes, and
 * the kinds of image it may be. Vector images are left out: they can carry script.
 */
export const HOME_LOGO_KILOBYTES = 256;
export const homeLogoTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** The company home's colors and logo as the CSS custom properties its pages read. */
export const homeProperties = (home: { theme: HomeTheme; logo: string | null }): Record<string, string> => ({
  "--ow-home-primary": home.theme.primary, ...(home.theme.surface ? { "--ow-home-surface": home.theme.surface } : {}),
  ...(home.logo ? { "--ow-home-logo": `url("${home.logo}")` } : {}),
});
