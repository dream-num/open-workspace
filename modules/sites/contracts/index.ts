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
}

/** A file as a person or a program sends it. Text is sent as it is; pictures and other bytes in base64. */
export interface SiteFileInput {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}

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

export const fieldTypes = ["text", "number", "date", "boolean", "choice"] as const;
export type FieldType = (typeof fieldTypes)[number];

/**
 * A field of a binding: a column of its target, named by its header so that inserting or moving columns keeps it
 * (SITE-14). A field the server fills (`filledBy`) is never set by a page: who submitted, or when.
 */
export interface BindingField {
  header: string;
  type: FieldType;
  /** The values a choice takes. */
  choices?: string[];
  visible: boolean;
  writable: boolean;
  required: boolean;
  filledBy?: "submitter" | "time";
}

/** What a binding lets pages do: list its records, add one, and change a record's writable fields (S3). */
export const bindingOperations = ["list", "append", "update"] as const;
export type BindingOperation = (typeof bindingOperations)[number];

/**
 * A declared connection between a Site's pages and data in a spreadsheet (docs/design/sites.md, section 5). It keeps
 * what stays when people edit the workbook: the worksheet's id and a named range's or a table's id, never an address;
 * a range picked as A5:C20 becomes a named range of the workbook. Data is read and written as the visitor.
 */
export interface DataBinding {
  id: string;
  site: string;
  /** How pages name it, as `data-ow-list="<name>"`, unique in its Site. */
  name: string;
  /** The workbook, a file of Drive. */
  source: string;
  sheet: { id: string };
  target: { name: { id: string } } | { table: { id: string } };
  direction: "read" | "readwrite";
  operations: BindingOperation[];
  allow: { download: boolean };
  fields: BindingField[];
  createdAt: number;
  createdBy: SitePerson;
  updatedAt: number;
}

/** A binding with where its target is now, or why it needs repair (the validator). */
export interface BindingState {
  state: "ok" | "broken" | "unreadable";
  /** What is wrong, for the person who can repair it. */
  reason?: string;
  /** Where the target is now, such as Devices!A6:C21. */
  where?: string;
  /** The headers it has now, and the fields that no header names any more. */
  missing?: string[];
}

/** The type of resource a Drive file is, as a navigation item names a document of the workspace. */
export const DRIVE_FILE = "drive.file";

/** The organization's setting for landing on the company home after signing in (S4). */
export const HOME_LANDING = "sites.home.landing";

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
export const siteFileType = (path: string) => types[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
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

/**
 * The bridge between a Site's page in its frame and the workspace's page around it (SITE-10, SAT-12). The page posts a
 * request to its parent; the workspace's page answers only a frame it made, from the Site's origin, for the Site and
 * the release it opened there, and only the actions below, each of which the server checks again as the visitor.
 */
export const BRIDGE = "open-workspace.sites/1";
export const bridgeActions = ["site.info", "binding.describe", "binding.query", "binding.mutate", "binding.export", "binding.try"] as const;
export type BridgeAction = (typeof bridgeActions)[number];

/** The capability each of the bridge's actions on bound data is, asked as the visitor. */
export const bridgeCapabilities: Partial<Record<BridgeAction, string>> = {
  "binding.describe": "sites.binding.get", "binding.query": "sites.binding.query", "binding.mutate": "sites.binding.mutate", "binding.export": "sites.binding.export", "binding.try": "sites.binding.try",
};

/** The events a Site's page in the workspace follows, to read the Site again when someone else changed it. */
export const siteEventTypes = [
  "sites.project.updated", "sites.release.published", "sites.release.restored", "sites.proposal.created", "sites.proposal.decided", "sites.binding.changed",
] as const;

/** The events an open page follows to read bound data again: a binding changed, or its spreadsheet was saved (S3). */
export const BINDING_CHANGED = "sites.binding.changed";
export const SOURCE_SAVED = "files.file.saved";

export interface BridgeRequest {
  bridge: typeof BRIDGE;
  /** The page's own id for the request, which the answer repeats. */
  id: string;
  action: string;
  /** The Site the page says it is, which must be the one its frame shows. */
  site: string;
  input?: unknown;
}

/**
 * What the workspace's page tells a Site's page without being asked: the data behind a binding changed, or the
 * visitor's access to it did, so a list reads it again (S3).
 */
export interface BridgeNotice { bridge: typeof BRIDGE; event: "binding.changed"; binding: string }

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
}

/** The theme as the CSS custom properties a Site's pages read. */
export const themeProperties = (theme: SiteTheme): Record<string, string> => ({
  "--ow-site-primary": theme.primary, "--ow-site-surface": theme.surface, "--ow-site-text": theme.text, "--ow-site-font": theme.font,
});

/**
 * What Sites tells an assistant about the Site a person has open (COP-03): the Site, its draft version, the page and
 * the bound component selected, and how to read the page's source with the reader's own permission. It is the shape of
 * the context protocol's surface description (Copilot's `provideSurface`, C1), kept here so that Sites does not depend
 * on its reader: the Sites editor hands it to whatever reads surfaces.
 */
export function describeSiteSurface(input: { workspace: string; site: string; name: string; version: number; page: string; binding?: string; published?: number }) {
  const resource = { workspace: input.workspace, type: DRIVE_FILE, id: input.site };
  return {
    moduleId: "sites", surfaceId: `site:${input.site}`, providerId: "sites.editor",
    resources: [resource, { workspace: input.workspace, type: PUBLISHED_SITE, id: input.site }],
    selection: { page: input.page, ...(input.binding ? { binding: input.binding } : {}) },
    viewState: { name: input.name, draftVersion: input.version, ...(input.published ? { publishedRelease: input.published } : {}) },
    revision: String(input.version),
    contentRefs: [
      { resource, capability: "sites.file.read", input: { site: input.site, path: input.page, version: input.version }, description: "the HTML of the page that is open" },
      { resource, capability: "sites.project.get", input: { site: input.site }, description: "the Site: its files, theme, navigation and releases" },
      ...(input.binding ? [{ resource, capability: "sites.binding.get", input: { site: input.site, binding: input.binding }, description: "the selected binding's fields" }] : []),
    ],
  };
}
