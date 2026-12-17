import { isOfficeMentionId } from "@open-workspace/core/office-mention";
import type { ResourceLinkDeclaration, ResourceLinkTarget } from "@open-workspace/core/resource-links";

/*
 * Client-side Office resource link declarations, hash alias normalization, and target navigation helpers
 * (LK1; CHAT-129). Kept free of Univer SDK imports so `manifest.tsx` stays inside the first-script budget.
 */

const OFFICE_LINK_TYPE = ["office", "link"].join(".");

export const officeResourceLinks: ResourceLinkDeclaration = {
  module: "office",
  patterns: [
    "#/sheets/:file?range=:range",
    "#/sheets/:file",
    "#/slides/:file?slide=:slide",
    "#/slides/:file",
    "#/docs/:file?heading=:heading",
    "#/docs/:file",
    "#/file/:file?range=:range",
    "#/file/:file?slide=:slide",
    "#/file/:file?heading=:heading",
  ],
  types: [OFFICE_LINK_TYPE],
};

const ALIAS_ROUTE = /^#\/(?:sheets|slides|docs)\/([^/?#]+)(?:\?(.*))?$/;
const FILE_OR_ALIAS_ROUTE = /^#\/(?:file|sheets|slides|docs)\/([^/?#]+)(?:\?(.*))?$/;

/** Rewrites `#/sheets/:id?...`, `#/slides/:id?...`, and `#/docs/:id?...` to `#/file/:id?...` before the shell routes. */
export function normalizeOfficeLinkHash(
  location: Pick<Location, "hash" | "pathname" | "search">,
  history: Pick<History, "replaceState">,
): boolean {
  const match = ALIAS_ROUTE.exec(location.hash);
  if (!match) return false;
  const query = match[2] ? `?${match[2]}` : "";
  history.replaceState(null, "", `${location.pathname}${location.search}#/file/${match[1]}${query}`);
  return true;
}

/** Installs the alias hash normalizer at startup and on every `hashchange` before the workspace shell reads it. */
export function watchOfficeLinkRoutes(
  target: Pick<Window, "location" | "history" | "addEventListener">,
): void {
  normalizeOfficeLinkHash(target.location, target.history);
  target.addEventListener("hashchange", () => normalizeOfficeLinkHash(target.location, target.history));
}

export type OfficeLinkTarget = Pick<ResourceLinkTarget, "range" | "slide" | "heading">;

/** Notification links identify the exact comment, which may be a reply on any page. */
export function readCommentId(query: URLSearchParams) {
  const ids = query.getAll("commentId");
  if (ids.length === 1 && isOfficeMentionId(ids[0]) && !query.has("subUnit") && !query.has("commentThread")) return ids[0];
}

export function commentLinkQuery(subUnitId: string, threadId: string): string {
  return new URLSearchParams({ subUnit: subUnitId, commentThread: threadId }).toString();
}

/** A thread is addressed within one sheet, slide or other subunit of the already opened file. */
export function readCommentTarget(query: URLSearchParams) {
  const subUnits = query.getAll("subUnit");
  // Standalone Knowledge anchors carry the thread and optional reply. Passage links must resolve their ID first.
  const direct = query.get("anchorKind") === "comment" && query.has("thread") && !query.has("passage");
  if (direct && query.has("commentThread")) return;
  const threads = query.getAll(direct ? "thread" : "commentThread");
  if (query.has("commentId") || subUnits.length !== 1 || threads.length !== 1) return;
  const [subUnitId] = subUnits, [threadId] = threads;
  if (!subUnitId || !threadId || subUnitId.length > 256 || threadId.length > 256) return;
  if (direct && query.has("comment")) {
    const replies = query.getAll("comment");
    if (replies.length !== 1 || !isOfficeMentionId(replies[0])) return;
    return { subUnitId, threadId, commentId: replies[0] };
  }
  return { subUnitId, threadId };
}

/** Extracts `?range=`, `?slide=`, or `?heading=` from `hash` when it addresses `fileId`. */
export function readOfficeLinkTarget(hash: string, fileId: string): OfficeLinkTarget | undefined {
  const match = FILE_OR_ALIAS_ROUTE.exec(hash);
  if (!match?.[2]) return undefined;
  let routeId: string;
  try {
    routeId = decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
  if (routeId !== fileId) return undefined;
  const params = new URLSearchParams(match[2]);
  const range = params.get("range")?.trim() || undefined;
  const slide = params.get("slide")?.trim() || undefined;
  const heading = params.get("heading")?.trim() || undefined;
  if (!range && !slide && !heading) return undefined;
  return { ...(range ? { range } : {}), ...(slide ? { slide } : {}), ...(heading ? { heading } : {}) };
}

/** Splits an A1 sheet reference such as `Sheet2!A1:B5`, `'Q1 Budget'!A1:B5`, or `A1:B5`. */
export function parseSheetRangeTarget(raw: string): { sheetName?: string; range: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bang = trimmed.lastIndexOf("!");
  if (bang <= 0) return { range: trimmed };
  let sheetName = trimmed.slice(0, bang).trim();
  const range = trimmed.slice(bang + 1).trim();
  if (!range) return undefined;
  if (sheetName.length >= 2 && sheetName.startsWith("'") && sheetName.endsWith("'")) {
    sheetName = sheetName.slice(1, -1).replace(/''/g, "'");
  }
  return { ...(sheetName ? { sheetName } : {}), range };
}

export interface DocParagraphLike {
  startIndex: number;
  paragraphId?: string;
  paragraphStyle?: { namedStyleType?: number };
}

export interface DocBodyLike {
  dataStream?: string;
  paragraphs?: readonly DocParagraphLike[];
}

function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Finds the UTF-16 `[start, end]` range of a heading matching `target` by paragraph id, case-insensitive heading text,
 * or slug. Prefers heading-styled paragraphs before falling back to any paragraph with matching id or exact text.
 */
export function findHeadingOffset(
  body: DocBodyLike | undefined,
  target: string,
  isHeadingStyle: (style: number | undefined) => boolean = (style) => typeof style === "number" && style > 0,
): { start: number; end: number } | undefined {
  const stream = body?.dataStream;
  if (!stream || !body?.paragraphs?.length) return undefined;
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const slug = headingSlug(trimmed);

  const ends = [...body.paragraphs].sort((left, right) => left.startIndex - right.startIndex);
  let from = 0;
  let headingExact: { start: number; end: number } | undefined;
  let headingSlugMatch: { start: number; end: number } | undefined;
  let plainMatch: { start: number; end: number } | undefined;

  for (const para of ends) {
    const start = from;
    const end = para.startIndex;
    from = para.startIndex + 1;
    if (end <= start || end > stream.length) continue;
    const text = stream.slice(start, end).replace(/[\u0000-\u0008\u000a-\u001f]/g, "").trim();
    const isHeading = isHeadingStyle(para.paragraphStyle?.namedStyleType);

    if (para.paragraphId && para.paragraphId === trimmed) {
      if (isHeading) return { start, end };
      if (!plainMatch) plainMatch = { start, end };
    }
    if (!text) continue;
    if (text.toLowerCase() === lower) {
      if (isHeading && !headingExact) headingExact = { start, end };
      else if (!isHeading && !plainMatch) plainMatch = { start, end };
    } else if (isHeading && slug && headingSlug(text) === slug && !headingSlugMatch) {
      headingSlugMatch = { start, end };
    }
  }

  return headingExact ?? headingSlugMatch ?? plainMatch;
}

export interface LinkTargetSession {
  focusLinkTarget?(target: OfficeLinkTarget): boolean | Promise<boolean>;
}

/** Navigates an open Office editor session to `?range=`, `?slide=`, or `?heading=` on mount and on `hashchange`. */
export function watchOfficeLinkTarget(
  session: LinkTargetSession,
  fileId: string,
  targetWindow: Pick<Window, "location" | "addEventListener" | "removeEventListener"> = window,
): () => void {
  if (!session.focusLinkTarget) return () => {};
  let disposed = false;
  let lastKey = "";

  const apply = () => {
    if (disposed) return;
    const parsed = readOfficeLinkTarget(targetWindow.location.hash, fileId);
    if (!parsed) {
      lastKey = "";
      return;
    }
    const key = JSON.stringify(parsed);
    if (key === lastKey) return;
    lastKey = key;
    void Promise.resolve(session.focusLinkTarget?.(parsed)).catch(() => false);
  };

  targetWindow.addEventListener("hashchange", apply);
  apply();
  return () => {
    disposed = true;
    targetWindow.removeEventListener("hashchange", apply);
  };
}
