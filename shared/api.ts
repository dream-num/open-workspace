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
  /** Who the server takes the caller for. A local workspace has one person; accounts replace this. */
  user: User;
  modules: Partial<ModuleStatus>;
}
