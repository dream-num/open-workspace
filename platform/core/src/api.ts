import type { AvatarStyle, SignInOwed } from "./accounts.ts";
import type { ExtensionManifest } from "./extensions.ts";
import type { FeatureSuiteId } from "./feature-suites.ts";
import type { EffectiveInterface } from "./interface.ts";
/*
 * What the page and the workspace server say to each other, written once and used by both: the page through
 * platform/client-core/src/server.ts, the server from server/. Only types and plain constants live here, in syntax Node
 * runs as it is, so nothing in this folder may import from src/ or server/.
 */

import type { PendingInvitation, WorkspaceSummary } from "./organization.ts";

/** The server's own routes sit under this prefix. The Univer endpoints keep the paths the SDK gives them. */
export const API = "/workspace-api";
export const MAX_AVAILABILITY_IDS = 50;

export const routes = {
  /** GET: what the server can do right now, as a `ServerStatus`. */
  status: `${API}/server`,
  /**
   * GET, for whatever runs the server (a container platform, a load balancer), without signing in. `live`: 200 while
   * the process serves requests. `ready`: 200 with `{ ready: true }` while it can do its work, and 503 with
   * `{ ready: false, reason }` while it cannot: its database does not answer, or it is shutting down.
   */
  live: `${API}/health/live`,
  ready: `${API}/health/ready`,
  /** GET: the caller's catalog. With ?availability=id,id only the requested IDs and their availability are returned. */
  capabilities: `${API}/capabilities`,
  /** POST: runs one capability. The body is its input; the answer is its output, or an `ErrorBody`. */
  capability: (id: string) => `${API}/capabilities/${id}`,
  /** GET the local installation sign-in form. POST a one-use console token to establish its browser session. */
  installationSignIn: `${API}/installation/sign-in`,
  /** GET: who the caller is and how people sign in, as a `Session`. */
  session: `${API}/session`,
  /** PUT `{ workspace }`: the organization the caller's session works in from now on, among their memberships. */
  sessionWorkspace: `${API}/session/workspace`,
  /** POST: accepts an invitation the caller's verified address was sent; DELETE declines it. */
  invitation: (id: string) => `${API}/invitations/${id}`,
  /** GET: sends the browser to a way of signing in. `?return=` is the page address to come back to, as `#/…`. */
  signIn: (method: string) => `${API}/sign-in/${method}`,
  /** GET: where a way of signing in sends the browser back to. The answer is a redirect to the page. */
  signInReturn: (method: string) => `${API}/sign-in/${method}/callback`,
  /** POST: ends the caller's session. */
  signOut: `${API}/sign-out`,
  /** POST: the Model Context Protocol endpoint (Streamable HTTP), where programs call the server's tools. */
  mcp: `${API}/mcp`,
  /*
   * The workspace as an OAuth 2.1 authorization server for apps and programs (K1): the metadata at the addresses
   * RFC 8414 and RFC 9728 give, client registration (RFC 7591), authorization with PKCE, the token endpoint,
   * revocation (RFC 7009) and device authorization (RFC 8628). The page's own steps: describing a request, and
   * the person's answer to it.
   */
  oauthMetadata: "/.well-known/oauth-authorization-server",
  resourceMetadata: "/.well-known/oauth-protected-resource",
  oauthRegister: `${API}/oauth/register`,
  oauthAuthorize: `${API}/oauth/authorize`,
  oauthToken: `${API}/oauth/token`,
  oauthRevoke: `${API}/oauth/revoke`,
  oauthDevice: `${API}/oauth/device`,
  /** POST the parameters of an authorization request, or `{ userCode }`: what the page shows the person before they answer. */
  oauthRequest: `${API}/oauth/request`,
  /** POST the same with `{ approve }`: the person's answer. For a code flow it answers `{ redirect }`. */
  oauthConsent: `${API}/oauth/consent`,
  /** The one-time token stays in the page fragment until posted by the signed-in person. */
  platformLinkPage: (token: string) => `#/platform-link/${encodeURIComponent(token)}`,
  /** POST { token } to preview the speaker, organization and session account without consuming the address. */
  platformLinkRequest: `${API}/chat-platforms/link/request`,
  /** POST { token } to confirm the displayed link under the same session and consume the address. */
  platformLinkConfirm: `${API}/chat-platforms/link/confirm`,
  /**
   * GET: the link to a file that people share and apps open, outside the page's own addresses: it answers with a
   * redirect to the page, which opens the file as its kind wants (`#/open/<id>`). An iOS or Android app that claims
   * the workspace's links (`apple`, `android` below) opens it itself.
   */
  fileLink: (id: string) => `/d/${id}`,
  /** GET: the files Apple and Android read to let an app open the workspace's links; 404 until the deployment names its apps. */
  apple: "/.well-known/apple-app-site-association",
  android: "/.well-known/assetlinks.json",
  /** GET the caller's catalog; POST a `NewFile` without its id to add an entry. */
  files: `${API}/files`,
  /** PATCH a `FilePatch` (a field set to null is cleared); DELETE removes a file in Trash for good. */
  file: (id: string) => `${API}/files/${id}`,
  /**
   * GET a file's content; PUT `{ content, preview, base }` to save an editor's content. `base` is the
   * revision the content was read at; a file that was saved by someone else since answers 409.
   */
  fileContent: (id: string) => `${API}/files/${id}/content`,
  /** POST `{ name }`: a copy of the file and its content. */
  fileCopy: (id: string) => `${API}/files/${id}/copy`,
  /**
   * POST `{ initial? }`: opens an editor's file for collaboration (W8), making its unit from Drive's content, or from
   * `initial` when it has none. Answers `{ type, revision }`.
   */
  fileUnit: (id: string) => `${API}/files/${id}/unit`,
  /** POST `{ kind }`: an editor file made from an uploaded one, holding its bytes until an editor converts them. */
  fileConversion: (id: string) => `${API}/files/${id}/conversion`,
  /** PUT the bytes of a file, as `application/octet-stream`: they become the content of an entry added before. */
  fileBytes: (id: string) => `${API}/files/${id}/bytes`,
  /**
   * The parts a file owns (OD1, `file-parts.ts`). GET lists them as `FilePart[]`. POST adds one: the bytes as
   * `application/octet-stream`, with their media type in `?type=` and optionally the name they came under in
   * `?fileName=`. The answer is the `FilePart`, named by the SHA-256 of its bytes: 201 when it was added, 200 when the
   * file already had these bytes.
   */
  fileParts: (id: string) => `${API}/files/${id}/parts`,
  /** GET a part's bytes, whole or the `Range` asked for, with its SHA-256 as the `ETag`; HEAD answers the headers alone. */
  filePart: (id: string, name: string) => `${API}/files/${id}/parts/${name}`,
  /**
   * POST `{ files }`: the whole catalog of a browser, taken as it is. Only an empty catalog accepts one. The
   * answer is `{ ids }`: an id another file already has was replaced, and `ids` maps each such id to its new one.
   */
  catalogImport: `${API}/import`,
  /** PUT an editor's snapshot for an imported file, without the entry counting as saved again. */
  importedSnapshot: (id: string) => `${API}/import/${id}/snapshot`,
  /** POST a file's saved content as JSON; answers with a PNG of its first page. */
  cover: (unit: CoverUnit | ":unit") => `${API}/cover/${unit}`,
  /** GET the authorized file cover as WebP or PNG, including a Site home at its visible revision. */
  fileCover: (id: string) => `${API}/files/${id}/cover`,
  /** POST a whiteboard's content as JSON; answers with a PowerPoint file. */
  boardExport: `${API}/export/board`,
  /** GET: the active browser Univer license token for signed-in editors (never includes the server licenseKey). */
  officeLicense: `${API}/office/license`,
} as const;

/** The document types the server can draw a cover of. An app names one of them for each kind of file it makes. */
export const printableUnits = ["sheet", "doc", "slide", "board"] as const;
export type PrintableUnit = (typeof printableUnits)[number];
export const coverUnits = [...printableUnits, "base"] as const;
export type CoverUnit = (typeof coverUnits)[number];
/** Which renderer produces a file's cover: a Univer unit snapshot or a PDF page. */
export type CoverRenderKind = CoverUnit | "pdf";
/** How a Drive file is rendered and framed as a cover card. */
export interface CoverTarget {
  render: CoverRenderKind;
  unit: CoverUnit;
  whole?: boolean;
  ownBackground?: boolean;
}
/** Sent with a cover when only part of the picture is the cover: `left,top,width,height` in pixels. */
export const COVER_CROP = "X-Cover-Crop";
/** Sent with a persisted file cover to report the file revision it was rendered from. */
export const COVER_REVISION = "X-Cover-Revision";

const UPLOAD_COVER_BY_EXT: Readonly<Record<string, CoverTarget>> = {
  pdf: { render: "pdf", unit: "doc" },
  doc: { render: "doc", unit: "doc" },
  docx: { render: "doc", unit: "doc" },
  xls: { render: "sheet", unit: "sheet" },
  xlsx: { render: "sheet", unit: "sheet" },
  csv: { render: "sheet", unit: "sheet" },
  tsv: { render: "sheet", unit: "sheet" },
  ppt: { render: "slide", unit: "slide", whole: true },
  pptx: { render: "slide", unit: "slide", whole: true },
};

const UPLOAD_COVER_BY_MIME: Readonly<Record<string, CoverTarget>> = {
  "application/pdf": { render: "pdf", unit: "doc" },
  "application/msword": { render: "doc", unit: "doc" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { render: "doc", unit: "doc" },
  "application/vnd.ms-excel": { render: "sheet", unit: "sheet" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { render: "sheet", unit: "sheet" },
  "text/csv": { render: "sheet", unit: "sheet" },
  "text/tab-separated-values": { render: "sheet", unit: "sheet" },
  "application/vnd.ms-powerpoint": { render: "slide", unit: "slide", whole: true },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": { render: "slide", unit: "slide", whole: true },
};

/** Resolves whether a Drive file can have a server-rendered cover (native Univer, Office original, or PDF). */
export function coverTargetFor(file: { kind: string; name?: string; mediaType?: string }): CoverTarget | undefined {
  switch (file.kind) {
    case "doc":
    case "smartdoc":
      return { render: "doc", unit: "doc" };
    case "sheet":
      return { render: "sheet", unit: "sheet" };
    case "slide":
      return { render: "slide", unit: "slide", whole: true };
    case "base":
      return { render: "base", unit: "base" };
    case "board":
      return { render: "board", unit: "board", whole: true, ownBackground: true };
    case "pdf":
      return { render: "pdf", unit: "doc" };
    case "upload": {
      const ext = file.name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
      if (ext && UPLOAD_COVER_BY_EXT[ext]) return UPLOAD_COVER_BY_EXT[ext];
      const mime = file.mediaType?.split(";")[0]?.trim().toLowerCase();
      return mime ? UPLOAD_COVER_BY_MIME[mime] : undefined;
    }
    default:
      return undefined;
  }
}

/** The only form content sent to the thumbnail renderer. */
export interface FormCoverContent {
  title: string;
  accentColor: string;
  backgroundColor: string;
  headerArtwork?: string;
  headerImageData?: string;
  headerPosition?: { x: number; y: number };
  questions: { title: string; type: string; required: boolean; options?: string[]; scale?: number }[];
}

/** HTTP endpoints of the optional renderer, relative to WORKSPACE_COVERS_URL (T5). */
export const coverServiceRoutes = {
  ready: "health/ready",
  render: (unit: CoverUnit | "site" | "form") => `cover/${unit}`,
  renderPdf: "cover/pdf",
  printPdf: (unit: PrintableUnit) => `print/${unit}`,
} as const;

/** The renderer distinguishes missing assets and a missing browser from a healthy deployment. */
export type CoverServiceStatus = { ready: true } | { ready: false; reason: "page" | "browser" };


/** Says what a file's content is: `snapshot` is an editor's JSON, `bytes` a file as it was uploaded. */
export const CONTENT_KIND = "X-Content-Kind";
export type ContentKind = "snapshot" | "bytes";
/** Sent with a file's content: the revision it is, which a save made from it names as its `base`. */
export const CONTENT_REVISION = "X-Content-Revision";

/** A person, as the server knows them. The address and the picture come from where they signed in, if it gives them. */
export interface User { id: string; name: string; email?: string; picture?: string }

/** What a caller may do: `read` looks at content, `write` changes it. */
/** What a caller may do at all: read, change, and administer the deployment (Admin). */
export type Scope = "read" | "write" | "admin";

/** The identity bound to a mention's opaque access token. Grants are looked up on each call (AGP-084). */
export interface TaskCredential {
  person: string;
  /** The mentioned connector is the OAuth client. */
  client: string;
  workspace: string;
  task: string;
  scopes: ("read" | "write")[];
}

export const TASK_TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const TASK_REFERENCE_TOKEN_TYPE = "https://github.com/dream-num/open-workspace#task-reference";

/** The task grant at routes.oauthToken. A used or expired reference, or one for an ended task, yields invalid_grant. */
export interface TaskTokenExchange {
  grant_type: typeof TASK_TOKEN_EXCHANGE;
  /** The one-use reference from the A2A message, valid for ten minutes. */
  subject_token: string;
  /** RFC 8693's URI identifying the type of the task reference. */
  subject_token_type: typeof TASK_REFERENCE_TOKEN_TYPE;
}

/**
 * Whoever a request acts for, and what it may do. A person signs in; an agent is a program with an account of
 * its own; a service is a service account, an organization's own caller that works for no person (decision 0056).
 * Every route and every tool is given one of these, whichever way the caller proved who it is.
 * `workspace` is the organization the request works in, with the caller's role there; it is absent for someone
 * who signed in and belongs to no organization yet, who can do nothing but accept an invitation. A service account
 * always has one: the organization it belongs to, and no other.
 */
export interface Principal {
  user: User;
  kind: "person" | "agent" | "service";
  scopes: Scope[];
  workspace?: WorkspaceSummary;
  /**
   * Set when an app acts for the person with a token they granted it (K1): what they may do, narrowed by the grant.
   * For a service account it names the account itself and the standing its tokens hang on, so that work it asked
   * for which runs later is checked against that standing as an app's is against its grant.
   */
  via?: Delegation;
}

/** Per-client rules administrators set on outside OAuth/MCP agents coming into the workspace (V.8; ADR 0080). */
export interface OAuthClientPolicyRules {
  /** Who may connect or call through this outside client. Absent or `everyone: true` allows all organization members. */
  audience?: {
    everyone?: boolean;
    users?: string[];
    groups?: string[];
    departments?: string[];
  };
  /** Toolsets / modules this outside client may list or invoke (e.g. `["drive", "office"]`). Absent or empty allows all. */
  allowedToolsets?: string[];
  /** When true, this outside client may only invoke read-only queries (`kind === "query"` & `effect === "none"`); write/admin scopes are stripped. */
  readOnly?: boolean;
  /** BP30 sensitivity label IDs or names whose labeled files cannot be read or listed by this outside client. */
  blockedSensitivityLabels?: string[];
}

/** An app acting for a person, by the grant they gave it in one organization; or a service account, by its own standing. */
export interface Delegation {
  /** The app's client id. */
  client: string;
  /** The app's name, as it registered. */
  name: string;
  /** The grant; taking it away stops the app's calls and its tasks at once. */
  grant: string;
  /** Present when the verified credential is bound to this mention task and its recorded reach. */
  task?: string;
  /**
   * Present when the grant gives the app what its person may administer (`administer`). Without it an app never
   * stands as an administrator, whatever its person's role.
   */
  administer?: true;
  /**
   * The terminal trust the call's token was issued under (a device sign-in, section 11, item 23 of
   * requirements-agent-permissions.md): the tokens of that one approval and their refreshes carry it, no other token
   * of the grant does. Present only while it holds; work queued by the call keeps it, to read it again when it runs.
   */
  trust?: string;
  /**
   * Until when that trust holds: before then a rule that says "ask first" counts as the person's own asking for the
   * call. The person's choice, cut to the organization's longest from when it started, read afresh at each call.
   */
  trustedUntil?: number;
  /** Organization-enforced policy rules for this outside client (V.8: audience, allowedToolsets, readOnly, blockedSensitivityLabels). */
  rules?: OAuthClientPolicyRules;
  /** Set when the caller is outside the client's configured audience (enforced as 403 forbidden across HTTP and MCP). */
  audienceRefused?: true;
}

/**
 * The ways people can sign in to a workspace. `local` is a workspace on one's own machine: no accounts, one
 * person. The others are for a shared workspace: a password, an OAuth 2.0 provider such as GitHub, an OpenID
 * Connect provider (what most company directories speak), or SAML.
 */
export type SignInKind = "local" | "password" | "oauth2" | "oidc" | "saml";
export interface SignInMethod {
  id: string;
  kind: SignInKind;
  /** What the sign-in page calls it: "Local workspace", "Continue with GitHub". */
  name: string;
  /** Where the browser goes to start signing in. Absent when there is nothing to do, as with `local`. */
  start?: string;
}

/**
 * When signing in does not end in a session, the browser comes back to the page with this in the address,
 * as `?sign-in-error=denied`. `denied`: the person said no at the provider. `not-allowed`: they signed in
 * there, and this workspace does not admit them. `failed`: anything else, with the reason in the server's log.
 */
export const SIGN_IN_ERROR = "sign-in-error";
export type SignInError = "denied" | "not-allowed" | "failed";

export interface Session {
  /** `null` when the caller has to sign in first. */
  principal: Principal | null;
  methods: SignInMethod[];
  /** The organizations the caller belongs to, to switch among. Absent before signing in. */
  workspaces?: WorkspaceSummary[];
  /** Invitations waiting for the caller's verified address. */
  invitations?: PendingInvitation[];
  /**
   * Set, with `principal` null, when someone is signed in but their organization requires a second step or a security
   * key this session did not present (BP18): the page shows the step that enrolls it, or asks them to sign in again.
   */
  owed?: SignInOwed;
  /**
   * The services, by module id, the caller's organization turned off (EXT-11): the page leaves their apps out, and
   * the server refuses their capabilities whatever the page shows.
   */
  servicesOff?: string[];
  /** Enabled deployment extensions for the signed-in organization. */
  extensions?: ExtensionManifest[];
  /** Effective visible Feature Suites for the signed-in organization (BP93). */
  enabledSuites?: FeatureSuiteId[];
  /** How the active organization displays members without a profile picture. */
  defaultAvatarStyle?: AvatarStyle;
  /** Whether the signed-in organization has at least one enabled AI model connection with an enabled model (BP70 / Part P.3). */
  modelsConfigured?: boolean;
  /** The effective interface pack and personal appearance for the active organization (U8). */
  interface?: EffectiveInterface;
}

/**
 * What each part of the server reports about itself, under the part's name. A part that is not installed is
 * absent, and the page offers what depends on it only when it is there. A new module adds its line here.
 */
export interface ModuleStatus {
  exchange: {
    /** Whether the server's Univer license is in order. When it is not, the SDK allows ten exports a month. */
    licensed: boolean;
    exportQuota: { limit: number | null; remaining: number | null } | null;
  };
  /** The optional renderer can be absent or temporarily unreachable. */
  covers: { ready: boolean; reason?: "page" | "browser" | "unconfigured" | "unavailable" };
  /** Present when the server keeps the file catalog and the content, so the page stores nothing itself. */
  files: { ready: boolean };
  /** Present when the Forms module is active. */
  forms?: { ready: boolean };
  /** The deployment's public language choices for the sign-in page. */
  localization: { allowedUiLocales: string[]; fallback: string };
}

export interface ServerStatus {
  ok: true;
  modules: Partial<ModuleStatus>;
  /** Deployment-level effective default interface pack for pre-sign-in / public / guest pages (U8). */
  interface?: { pack: string; defaultPalette?: string; installed?: string[] };
}
