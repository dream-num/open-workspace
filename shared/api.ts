/*
 * What the page and the workspace server say to each other, written once and used by both: the page through
 * src/platform/server.ts, the server from server/. Only types and plain constants live here, in syntax Node
 * runs as it is, so nothing in this folder may import from src/ or server/.
 */

/** The server's own routes sit under this prefix. The Univer endpoints keep the paths the SDK gives them. */
export const API = "/workspace-api";

export const routes = {
  /** GET: what the server can do right now, as a `ServerStatus`. */
  status: `${API}/server`,
  /** GET: who the caller is and how people sign in, as a `Session`. */
  session: `${API}/session`,
  /** POST: the Model Context Protocol endpoint (Streamable HTTP), where programs call the server's tools. */
  mcp: `${API}/mcp`,
  /** POST a file's saved content as JSON; answers with a PNG of its first page. */
  cover: (unit: CoverUnit | ":unit") => `${API}/cover/${unit}`,
  /** POST a whiteboard's content as JSON; answers with a PowerPoint file. */
  boardExport: `${API}/export/board`,
} as const;

/** The document types the server can draw a cover of. An app names one of them for each kind of file it makes. */
export const coverUnits = ["sheet", "doc", "slide", "board", "base"] as const;
export type CoverUnit = (typeof coverUnits)[number];
/** Sent with a cover when only part of the picture is the cover: `left,top,width,height` in pixels. */
export const COVER_CROP = "X-Cover-Crop";

/** A person, as the server knows them. */
export interface User { id: string; name: string }

/** What a caller may do: `read` looks at content, `write` changes it. */
export type Scope = "read" | "write";

/**
 * Whoever a request acts for, and what it may do. A person signs in; an agent is a program with an account of
 * its own. Every route and every tool is given one of these, whichever way the caller proved who it is.
 */
export interface Principal { user: User; kind: "person" | "agent"; scopes: Scope[] }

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

export interface Session {
  /** `null` when the caller has to sign in first. */
  principal: Principal | null;
  methods: SignInMethod[];
}

/**
 * What each part of the server reports about itself, under the part's name. A part that is not installed is
 * absent, and the page offers what depends on it only when it is there. A new module adds its line here.
 */
export interface ModuleStatus {
  exchange: {
    /** Whether the server has a Univer license pair; without one the SDK allows ten exports a month. */
    licensed: boolean;
    exportQuota: { limit: number | null; remaining: number | null } | null;
  };
  /** Whether covers can be drawn: that needs the render page built (`page`) and a Chromium browser (`browser`). */
  covers: { ready: boolean; reason?: "page" | "browser" };
}

export interface ServerStatus {
  ok: true;
  modules: Partial<ModuleStatus>;
}
