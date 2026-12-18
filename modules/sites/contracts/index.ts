import type { Subject } from "@open-workspace/core/access";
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
export { dashboards, dashboardScript, sampleColumns, sampleRows, type Dashboard } from "./dashboard.ts";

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
  /** A native image result stored with this version of the Site. */
  rendered?: true;
}

/** What a publisher can review before releasing this draft version. Drive media use their current bytes. */
export interface SitePublicationReview {
  token: string;
  media: { path: string; hash: string }[];
  audience: Subject[];
  /** Drive membership or an access list the caller cannot enumerate also gives access. */
  inherited: boolean;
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

/*
 * A Site's languages (G8; GLB-053, GLB-044). A Site says which languages its pages are written in, which one it falls
 * back to, and how a page in another language is found; each language's direction follows from its tag. A visitor's
 * language is worked out within these, from what they choose, their own settings and their browser, and never from the
 * author's. The setting is part of the draft's version, so a release fixes it with the pages.
 */

/** How a page in a language other than the default is found. `prefix`: under a folder named by the tag, such as `fr-FR/index.html`, falling back to the default's page. `single`: one set of pages, marked with the language. */
export const languageRoutings = ["prefix", "single"] as const;
export type LanguageRouting = (typeof languageRoutings)[number];
export interface SiteLanguages {
  /** BCP 47 tags, the default among them, at most 20. */
  supported: string[];
  default: string;
  routing: LanguageRouting;
}
/** The most languages one Site declares. */
export const MOST_SITE_LANGUAGES = 20;

/** The languages written right to left, by their primary subtag: Arabic, Persian, Hebrew, Urdu, Pashto, Dhivehi, Yiddish, Sindhi, Kurdish (Sorani), Uyghur. */
const rightToLeft = new Set(["ar", "fa", "he", "iw", "ur", "ps", "dv", "yi", "sd", "ckb", "ug"]);
/** The direction a language is written in, from its tag; a script subtag says it where it is given. */
export function directionOfTag(tag: string): "ltr" | "rtl" {
  const parts = tag.toLowerCase().split("-");
  const script = parts.find((part, index) => index > 0 && part.length === 4);
  if (script) return ["arab", "hebr", "thaa", "syrc", "nkoo", "adlm", "rohg"].includes(script) ? "rtl" : "ltr";
  return rightToLeft.has(parts[0]) ? "rtl" : "ltr";
}

/** How a visitor's language was arrived at: what they chose here, their settings, their browser, or the Site's default. */
export type LanguageSource = "chosen" | "settings" | "browser" | "default";

export interface SiteAnnouncementBanner {
  enabled: boolean;
  message: string;
  linkLabel?: string;
  linkUrl?: string;
  color?: string;
  homeOnly?: boolean;
}

export interface SiteAnalyticsReport {
  site: string;
  daysWindow: number;
  totalViews: number;
  analyticsId: string | null;
  days: { day: string; views: number }[];
  topPages: { path: string; views: number }[];
}

export interface SiteProject {
  id: string;
  linkedSheets?: number;
  pendingBindings?: number;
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
  /** Whether the published site is accessible anonymously without signing in (BP38; requires organization `sites.publicPublishing`). */
  publicAccess?: boolean;
  /** Optional custom hostname mapped to this published site, e.g. `docs.example.com` (BP38). */
  customDomain?: string | null;
  /** Whether public search engines are allowed to index this public site (BP38; false emits noindex). */
  searchIndexing?: boolean;
  /** Optional external analytics measurement identifier (BP38). */
  analyticsId?: string | null;
  /** Optional announcement banner displayed above the published site (BP38). */
  announcementBanner?: SiteAnnouncementBanner | null;
  /** Timestamp when the site was last unpublished, if currently offline (BP38). */
  unpublishedAt?: number | null;
  /** Shareable anonymous public URL when publicly published (BP38). */
  publicUrl?: string | null;
  /** The release its address serves, or `null` before it is published. */
  published: SiteRelease | null;
  updatedAt: number;
  updatedBy: SitePerson;
  access: SiteAccess;
  /** The team Drive it is in, when it is in one. */
  driveId?: string;
  /** The languages the draft declares (G8). Absent: the Site declares none, and its pages say their own. */
  languages?: SiteLanguages;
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

const CUSTOM_DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ANALYTICS_ID = /^[A-Za-z0-9_-]{3,40}$/;

/** What is wrong with a Site's custom domain hostname, or `undefined` when valid. */
export function customDomainProblem(domain: string): string | undefined {
  const normalized = domain.trim().toLowerCase();
  if (!CUSTOM_DOMAIN.test(normalized)) return "A custom domain must be a valid hostname such as docs.example.com.";
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local")) {
    return "Local hostnames cannot be used as a Site custom domain.";
  }
  return undefined;
}

/** What is wrong with a Site's analytics measurement id, or `undefined` when valid. */
export function analyticsIdProblem(id: string): string | undefined {
  const normalized = id.trim();
  if (!ANALYTICS_ID.test(normalized)) return "An analytics ID must be 3 to 40 letters, digits, hyphens or underscores (for example G-XXXXXXXXXX).";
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
  /** The anonymous public site address, viewable without signing in when publicAccess is enabled (BP38). */
  publicView: (address: string, page?: string) => `#/public-sites/${address}${page ? `/${page}` : ""}`,
  /** A draft version, for the people who may edit or publish the Site. */
  preview: (site: string, version: number) => `#/sites/preview/${site}/${version}`,
  /** The published address, a path of the workspace's origin that leads to `view` (or `publicView` when unauthenticated and public). */
  published: (name: string) => `/s/${name}`,
  /** Explicit public path of the workspace's origin that leads to `publicView`. */
  publicPath: (name: string) => `/public/s/${name}`,
};

/** The paths of a Site's origin. Every one but the bridge's script carries a ticket that names the visitor and what they see. */
export const originPaths = {
  frame: (ticket: string, path = "") => `/t/${ticket}/${path}`,
  publicFrame: (ticket: string, path = "") => `/p/${ticket}/${path}`,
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
/**
 * What a page may ask: its own display information, and for each binding of the Site what the visitor may do with it,
 * its records, one more record and a download. A request names a binding and never a file, a worksheet or a range.
 */
export const bridgeActions = ["site.info", "binding.list", "binding.query", "binding.append", "binding.export", "binding.check", "binding.try", "binding.live", "binding.cell.read", "binding.cell.write"] as const;
export type BridgeAction = (typeof bridgeActions)[number];

/**
 * What the workspace's page tells a page that asked for `binding.live` (S3), on the port of that request, for as long
 * as the frame is open. A notice carries no data: `binding.changed` says that the workbook behind a binding changed, and
 * the page asks for the records again, as its visitor and checked again; `binding.access` says what the visitor may do
 * with a binding now, which takes data off the page the moment reading ends.
 */
export interface BridgeNotice {
  bridge: typeof BRIDGE;
  notice: "binding.changed" | "binding.access";
  /** The binding's id, and the name a page declares it by. */
  binding: string;
  name: string;
  access?: BindingAccess;
}

/**
 * What only the workspace's page asks about a frame, never the page in it (`POST /workspace-api/sites/frame-data` with
 * this action): each binding with what the visitor may do now, and, for one they may read, the workbook's file id, so
 * that the page can tell which of the live channel's events are about it. The id is the visitor's to know, since they
 * may read the file; it is not passed on to the Site's page.
 */
export const FRAME_WATCH = "binding.watch";
export interface BindingWatch {
  bindings: { id: string; name: string; access: BindingAccess; source?: string }[];
}
/** The events of the live channel that tell the workspace's page a workbook changed: Drive's copy saved, or a program's tool. */
export const bindingLiveEvents = ["files.file.saved", "office.document.changed"] as const;

export const siteEventTypes = [
  "sites.project.updated", "sites.release.published", "sites.release.restored", "sites.release.unpublished", "sites.proposal.created", "sites.proposal.decided", "sites.binding.changed",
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
  /**
   * The language this visitor is shown, its direction and how it was arrived at, with the languages the Site offers
   * (G8, GLB-053): the visitor's, worked out within the Site's, never its author's. Absent where the Site declares none.
   */
  language?: { tag: string; direction: "ltr" | "rtl"; source: LanguageSource; supported: { tag: string; direction: "ltr" | "rtl" }[] };
  /** Optional announcement banner configured for the Site (BP38). */
  announcementBanner?: SiteAnnouncementBanner | null;
  /** Whether the frame is serving an anonymous public view (BP38). */
  publicAccess?: boolean;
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

/*
 * Binding to a sheet (docs/design/sites.md, section 5; SITE-03, SITE-04, SITE-14): a declared connection between a
 * component of a page and data in a spreadsheet. A binding keeps what stays when the sheet is edited: the workbook, the
 * worksheet by its id, and a named range or a table by its id, never a cell address; its fields are columns named by
 * their headers. It is part of the draft's version, so a release fixes it with the pages. It holds no data: the data
 * is read, written and downloaded at each request as whoever is looking, with their own permission on the workbook.
 */

export const bindingFieldTypes = ["text", "number", "date", "boolean", "choice"] as const;
export type BindingFieldType = (typeof bindingFieldTypes)[number];

/** A column of the target, named by its header so that inserting or moving columns keeps it. */
export interface BindingField {
  header: string;
  type: BindingFieldType;
  /** Whether a list shows it and a download holds it. */
  visible: boolean;
  /** Whether a form may set it. */
  writable: boolean;
  /** Whether a record needs a value for it. */
  required: boolean;
  /** For a choice: the values it may take. */
  choices?: string[];
  /** Filled by the server when a record is added: who submitted it, or when. A page cannot set it. */
  filledBy?: "submitter" | "time";
}

/** What a binding points at in the worksheet, by an id that stays through renames, inserted rows and inserted columns. */
export type BindingTarget = { name: { id: string } } | { table: { id: string } } | { cell: string };
export const bindingOperations = ["list", "append", "cell"] as const;
export type BindingOperation = (typeof bindingOperations)[number];

export interface DataBinding {
  id: string;
  /** What a page declares its components by, such as `data-workspace-list="equipment"`: unique in the Site. */
  name: string;
  /** The workbook, a file of Drive. */
  source: ResourceRef;
  sheet: { id: string };
  target: BindingTarget;
  /** `readwrite` when a form adds records; a `read` binding never writes. */
  direction: "read" | "readwrite";
  allow: { download: boolean };
  fields: BindingField[];
  operations: BindingOperation[];
}

/** Input types that the page bridge can bind to a scalar cell. */
export const CELL_INPUT_TYPES: readonly string[] = ["text", "number", "range", "checkbox"];
/** A fixed cell reference for an approved scalar binding. */
export const CELL_ADDRESS = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;
export const cellReference = (source: string, sheet: string, cell: string) =>
  [encodeURIComponent(source), encodeURIComponent(sheet), cell].join(":");

/** The name a page uses for an approved binding. */
export const BINDING_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** What a page sends as a submission's id, made once for a record and sent again on a retry. */
export const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,100}$/;

/** A binding as someone who may only see the published site learns of it: its fields, never where the data is. */
export interface BindingView {
  id: string;
  name: string;
  operations: BindingOperation[];
  /** The fields a list shows or a form sets, in the binding's order. */
  fields: Pick<BindingField, "header" | "type" | "visible" | "writable" | "required" | "choices" | "filledBy">[];
  /** What the caller may do now, by their own permission on the workbook and what the binding allows. */
  access: BindingAccess;
}

export interface BindingAccess {
  /** See its records. */
  read: boolean;
  /** Add a record. */
  append: boolean;
  /** Present on scalar bindings. */
  writeCell?: boolean;
  /** Download its records. */
  download: boolean;
  /** Why not, in words for the person, for each of the three that is false. */
  reasons: { read?: string; append?: string; download?: string };
}

/** What is wrong with a binding that cannot be resolved, for whoever repairs it. */
export const bindingProblems = ["source", "sheet", "name", "table", "field", "office"] as const;
export type BindingProblem = (typeof bindingProblems)[number];

/** Where a binding stands when a draft is validated, as the person validating may know it. */
export interface BindingState {
  binding: string;
  name: string;
  /**
   * `ready`: it resolves. `repair`: what it points at is gone, and `problem` says what. `unknown`: the caller may not
   * read the workbook, so nothing is said of it. `unavailable`: the spreadsheets are not there to ask.
   */
  state: "ready" | "repair" | "unknown" | "unavailable";
  problem?: BindingProblem;
  /** What to do, in words. */
  message?: string;
}

export type BoundValue = string | number | boolean | null;

/** A page of a list's records: only the binding's visible fields, each record by header. */
export interface BoundRecords {
  binding: string;
  fields: Pick<BindingField, "header" | "type">[];
  /**
   * How the values are to be read (G8, GLB-042): a number is a number, a date a plain date such as 2026-11-24, worked
   * out from the workbook's own date system; the workbook's own locale is said so that a page shows them in its visitor's
   * format, never by parsing what a sheet displays. Absent where the workbook's settings cannot be read.
   */
  format?: BoundFormat;
  records: Record<string, BoundValue>[];
  /** How many records match the filters, on every page. */
  total: number;
  page: number;
  pageSize: number;
}

/** A workbook's own settings, as bound values are read by them. */
export interface BoundFormat { dateSystem: "1900" | "1904"; contentLanguage: string; calculationLocale: string; calculationTimeZone: string }

export const filterOperators = ["equals", "contains", "above", "below"] as const;
export interface BoundFilter { field: string; operator: (typeof filterOperators)[number]; value: string | number | boolean }
export interface BoundSort { field: string; direction?: "ascending" | "descending" }

/** What a list asks for. It names fields of the binding and nothing of the sheet. */
export interface BoundQuery { fields?: string[]; page?: number; pageSize?: number; sort?: BoundSort; filters?: BoundFilter[] }

/** The most records a page of a list holds, and how many it holds when none is said. */
export const MOST_PAGE_RECORDS = 200;
export const PAGE_RECORDS = 50;

/** A record a form added: where it stands once the workbook has it. */
export interface BoundSubmission {
  binding: string;
  submission: string;
  /** `saved`: the workbook's collaboration confirmed the record. A submission is not answered before that. */
  state: "saved";
  /** The record's visible fields as written, the server's own among them. */
  record: Record<string, BoundValue>;
}

/** A download of a binding's records: its visible fields and nothing else of the workbook. */
export interface BoundExport {
  binding: string;
  filename: string;
  type: "text/csv";
  /** `all`: every record the binding holds. `filtered`: the records the filters given leave. */
  scope: "all" | "filtered";
  records: number;
  fields: string[];
  /** The file's text, UTF-8. */
  content: string;
}

/**
 * A record a form would add, worked out without being saved (S3): the values the visitor tried, the fields the server
 * fills, and what the sheet's formulas make of them. Nothing of it is kept, and nobody else sees it.
 */
export interface BoundTrial {
  binding: string;
  state: "unsaved";
  /** The record's visible and writable fields, by header, as they would be written and worked out. */
  record: Record<string, BoundValue>;
}

/**
 * How often the workspace's page asks whether its visitor may still see the bindings of an open frame, all of them in
 * one request: access taken away shows within 5 seconds (SITE-14). Values themselves are not asked for on a clock; the
 * live channel says when a workbook changed (S3).
 */
export const BINDING_RECHECK_MS = 4000;
