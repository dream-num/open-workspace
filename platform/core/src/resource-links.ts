import type { CoverUnit } from "./api.ts";
import type { JsonSchema } from "./capability.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Workspace resource links and per-reader cards (LK0; CHAT-129, CHAT-130, CHAT-134 to CHAT-137).
 *
 * Modules declare the URL patterns of their resources and resolve references for one caller at a time through
 * the authorization service. Chat and other consumers never parse another module's routes and never store
 * titles, covers, or excerpts — only the link and its ResourceRef. A reader without access receives only
 * `state: "restricted"` and learns nothing about the resource.
 */

export const resolvedCardKinds = [
  "doc",
  "smartdoc",
  "sheet",
  "slide",
  "pdf",
  "board",
  "base",
  "form",
  "site",
  "event",
  "meeting",
  "message",
  "task",
  "upload",
  "folder",
] as const;
export type ResolvedCardKind = (typeof resolvedCardKinds)[number];

export const resolvedCardStates = ["ok", "restricted", "trashed", "deleted"] as const;
export type ResolvedCardState = (typeof resolvedCardStates)[number];

export const resolvedCardRoles = ["viewer", "commenter", "editor", "manager"] as const;
export type ResolvedCardRole = (typeof resolvedCardRoles)[number];

export interface ResourceLinkDeclaration {
  /** Owning module id, e.g. "drive", "office", "calendar", "meet", "chat", "sites", "todos", "forms". */
  module: string;
  /**
   * Relative patterns against the deployment's public address with named `:param` segments, e.g.
   * `"#/sheets/:file"`, `"#/sheets/:file?range=:range"`, `"/d/:file"`.
   */
  patterns: readonly string[];
  /** Resource types (`<module>.<type>`) resolved by this declaration, e.g. `["drive.file", "drive.folder"]`. */
  types: readonly string[];
  /** Optional map from a pattern string to its `<module>.<type>` when a declaration covers multiple types. */
  patternTypes?: Readonly<Record<string, string>>;
  /** Optional parameter name carrying the resource id (defaults to common id parameter names or the last path param). */
  idParam?: string;
}

export interface ResourceLinkTarget {
  range?: string;
  slide?: string;
  heading?: string;
  thread?: string;
  /** Extra named parameters captured from the matched pattern (e.g. `conversation` for a Chat message link). */
  params?: Record<string, string>;
}

/** What a message or document stores for a workspace link: the URL, its ResourceRef, and optional target only. */
export interface StoredResourceLink {
  url: string;
  ref: ResourceRef;
  target?: ResourceLinkTarget;
}

export interface ParsedResourceLink extends StoredResourceLink {
  module: string;
}

export type ResolvedCardCover =
  | { unit: CoverUnit; savedAt: number; whole?: boolean; ownBackground?: boolean }
  | { image: string };

export interface ResolvedCardOwner {
  id: string;
  name: string;
  avatar?: string;
  isCaller: boolean;
}

export interface ResolvedCardActivity {
  savedAt: number;
  lastEditorName?: string;
  openedAt?: number;
}

export interface ResolvedCardReader {
  role: ResolvedCardRole;
  canShare: boolean;
  canManage: boolean;
}

export type ResolvedCardGrant =
  | { to: "conversation"; role: "viewer" | "commenter" | "editor" }
  | { to: "members"; count: number };

export interface ResolvedCardBase {
  ref: ResourceRef;
  target?: ResourceLinkTarget;
  url?: string;
}

export interface ResolvedCardOk extends ResolvedCardBase {
  state: "ok";
  kind: ResolvedCardKind;
  name: string;
  cover?: ResolvedCardCover;
  owner: ResolvedCardOwner;
  activity: ResolvedCardActivity;
  reader: ResolvedCardReader;
  grant?: ResolvedCardGrant;
  cannotOpen?: number;
  summarize: boolean;
  /** Optional module-specific presentation fields for custom card bodies (e.g. event time, meeting state). */
  details?: Record<string, unknown>;
}

export interface ResolvedCardRestricted extends ResolvedCardBase {
  state: "restricted";
  /** True only when the owning module allows access requests for this resource kind. */
  canRequestAccess?: boolean;
}

export interface ResolvedCardTrashed extends ResolvedCardBase {
  state: "trashed";
  name?: string;
}

export interface ResolvedCardDeleted extends ResolvedCardBase {
  state: "deleted";
}

export type ResolvedCard =
  | ResolvedCardOk
  | ResolvedCardRestricted
  | ResolvedCardTrashed
  | ResolvedCardDeleted;

/** Strips any unintended fields from a non-ok card so a restricted or deleted reader learns nothing private. */
export function sanitizeResolvedCard(card: ResolvedCard): ResolvedCard {
  const base: ResolvedCardBase = {
    ref: card.ref,
    ...(card.target ? { target: card.target } : {}),
    ...(card.url ? { url: card.url } : {}),
  };
  if (card.state === "restricted") {
    return { ...base, state: "restricted", ...(card.canRequestAccess ? { canRequestAccess: true } : {}) };
  }
  if (card.state === "deleted") return { ...base, state: "deleted" };
  if (card.state === "trashed") return { ...base, state: "trashed", ...(card.name ? { name: card.name } : {}) };
  return card;
}

/* ---- Pure URL pattern matching ---- */

interface CompiledPattern {
  declaration: ResourceLinkDeclaration;
  pattern: string;
  type: string;
  isHash: boolean;
  segments: { literal?: string; param?: string }[];
  query: { key: string; param: string }[];
  specificity: number;
}

const KNOWN_ID_PARAMS = ["id", "file", "folder", "message", "event", "meeting", "site", "task", "form", "thread"];
const TARGET_PARAMS = new Set(["range", "slide", "heading", "thread"]);

function compilePattern(declaration: ResourceLinkDeclaration, pattern: string): CompiledPattern {
  const trimmed = pattern.trim();
  const isHash = trimmed.startsWith("#");
  const withoutHash = isHash ? trimmed.slice(1) : trimmed;
  const qIndex = withoutHash.indexOf("?");
  const rawPath = (qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash).replace(/\/+$/, "") || "/";
  const rawQuery = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : "";

  const segments = rawPath
    .split("/")
    .filter(Boolean)
    .map((segment) => (segment.startsWith(":") && segment.length > 1 ? { param: segment.slice(1) } : { literal: segment }));

  const query: { key: string; param: string }[] = [];
  if (rawQuery) {
    for (const part of rawQuery.split("&")) {
      if (!part) continue;
      const eq = part.indexOf("=");
      const key = eq >= 0 ? part.slice(0, eq) : part;
      const value = eq >= 0 ? part.slice(eq + 1) : "";
      if (key && value.startsWith(":") && value.length > 1) {
        query.push({ key, param: value.slice(1) });
      }
    }
  }

  const literals = segments.filter((s) => s.literal !== undefined).length;
  const type = declaration.patternTypes?.[pattern] ?? declaration.types[0] ?? `${declaration.module}.resource`;
  // Prefer patterns with query constraints, then more literal path segments, then more total segments.
  const specificity = query.length * 1000 + literals * 100 + segments.length * 10;
  return { declaration, pattern, type, isHash, segments, query, specificity };
}

function parseSafeWorkspaceUrl(rawUrl: string, publicOriginOrUrl: string): URL | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  let base: URL;
  try {
    base = new URL(publicOriginOrUrl);
  } catch {
    return undefined;
  }
  let parsed: URL;
  try {
    // Allow relative workspace hash or root paths as well as full URLs matching the public origin.
    parsed = trimmed.startsWith("#") || trimmed.startsWith("/") ? new URL(trimmed, base.origin) : new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.origin !== base.origin) return undefined;
  return parsed;
}

function matchCompiled(compiled: CompiledPattern, parsed: URL): Record<string, string> | undefined {
  let rawPath: string;
  let searchParams: URLSearchParams;

  if (compiled.isHash) {
    if (!parsed.hash || !parsed.hash.startsWith("#")) return undefined;
    // Hash-routed links sit at the app root ("/" or "/index.html").
    if (parsed.pathname !== "/" && parsed.pathname !== "/index.html") return undefined;
    const hashBody = parsed.hash.slice(1);
    const qIndex = hashBody.indexOf("?");
    rawPath = (qIndex >= 0 ? hashBody.slice(0, qIndex) : hashBody).replace(/\/+$/, "") || "/";
    searchParams = new URLSearchParams(qIndex >= 0 ? hashBody.slice(qIndex + 1) : "");
  } else {
    rawPath = parsed.pathname.replace(/\/+$/, "") || "/";
    searchParams = parsed.searchParams;
  }

  const parts = rawPath.split("/").filter(Boolean);
  if (parts.length !== compiled.segments.length) return undefined;

  const captured: Record<string, string> = {};
  for (let i = 0; i < compiled.segments.length; i++) {
    const expected = compiled.segments[i]!;
    const actual = parts[i]!;
    if (expected.literal !== undefined) {
      if (actual !== expected.literal) return undefined;
    } else if (expected.param) {
      try {
        const decoded = decodeURIComponent(actual);
        if (!decoded || decoded.length > 200) return undefined;
        captured[expected.param] = decoded;
      } catch {
        return undefined;
      }
    }
  }

  for (const q of compiled.query) {
    const val = searchParams.get(q.key);
    if (!val || val.length > 200) return undefined;
    captured[q.param] = val;
  }

  return captured;
}

function pickResourceId(compiled: CompiledPattern, captured: Record<string, string>): { idParam: string; id: string } | undefined {
  const explicit = compiled.declaration.idParam;
  if (explicit && captured[explicit]) return { idParam: explicit, id: captured[explicit]! };
  // Prefer the last path parameter if it matches a known id parameter name, else check known id names, else last path param.
  const pathParams = compiled.segments.map((s) => s.param).filter((p): p is string => Boolean(p));
  for (let i = pathParams.length - 1; i >= 0; i--) {
    const name = pathParams[i]!;
    if (KNOWN_ID_PARAMS.includes(name) && captured[name]) return { idParam: name, id: captured[name]! };
  }
  for (const name of KNOWN_ID_PARAMS) {
    if (captured[name]) return { idParam: name, id: captured[name]! };
  }
  const last = pathParams[pathParams.length - 1];
  if (last && captured[last]) return { idParam: last, id: captured[last]! };
  return undefined;
}

/**
 * Matches a single URL against registered module resource link declarations for `publicOriginOrUrl`.
 * Returns `undefined` for outside origins, unrecognized paths, or malformed URLs.
 */
export function matchResourceLink(
  url: string,
  publicOriginOrUrl: string,
  declarations: readonly ResourceLinkDeclaration[],
  workspace = "",
): ParsedResourceLink | undefined {
  const parsed = parseSafeWorkspaceUrl(url, publicOriginOrUrl);
  if (!parsed) return undefined;

  const compiled = declarations
    .flatMap((decl) => decl.patterns.map((pattern) => compilePattern(decl, pattern)))
    .sort((a, b) => b.specificity - a.specificity);

  for (const candidate of compiled) {
    const captured = matchCompiled(candidate, parsed);
    if (!captured) continue;
    const chosen = pickResourceId(candidate, captured);
    if (!chosen) continue;

    const target: ResourceLinkTarget = {};
    const extraParams: Record<string, string> = {};
    for (const [key, value] of Object.entries(captured)) {
      if (key === chosen.idParam) continue;
      if (key === "range") target.range = value;
      else if (key === "slide") target.slide = value;
      else if (key === "heading") target.heading = value;
      else if (key === "thread") target.thread = value;
      else if (!TARGET_PARAMS.has(key)) extraParams[key] = value;
    }
    if (Object.keys(extraParams).length > 0) target.params = extraParams;
    const hasTarget = Object.keys(target).length > 0;

    return {
      url: parsed.href,
      module: candidate.declaration.module,
      ref: { workspace, type: candidate.type, id: chosen.id },
      ...(hasTarget ? { target } : {}),
    };
  }
  return undefined;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`)\]]+/gi;
const MARKDOWN_LINK = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/gi;

function trimTrailingPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 0 && /[.,;:!?)]$/.test(out)) {
    // Keep a closing paren if balanced inside the URL (e.g. Wikipedia-style paths).
    if (out.endsWith(")") && (out.match(/\(/g)?.length ?? 0) >= (out.match(/\)/g)?.length ?? 0)) break;
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Extracts up to `limit` (default 5) unique workspace links in order from plain text or markdown links `[label](url)`.
 */
export function extractResourceLinks(
  text: string,
  publicOriginOrUrl: string,
  declarations: readonly ResourceLinkDeclaration[],
  options?: { workspace?: string; limit?: number },
): ParsedResourceLink[] {
  if (!text || !declarations.length) return [];
  const limit = Math.max(0, options?.limit ?? 5);
  if (limit === 0) return [];
  const workspace = options?.workspace ?? "";

  const candidates: { index: number; url: string }[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK)) {
    if (match[1]) candidates.push({ index: match.index ?? 0, url: match[1] });
  }
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const cleaned = trimTrailingPunctuation(match[0]);
    if (cleaned) candidates.push({ index: match.index ?? 0, url: cleaned });
  }
  candidates.sort((a, b) => a.index - b.index);

  const results: ParsedResourceLink[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const matched = matchResourceLink(candidate.url, publicOriginOrUrl, declarations, workspace);
    if (!matched) continue;
    const dedupeKey = JSON.stringify([matched.ref.type, matched.ref.id, matched.target ?? null]);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push(matched);
    if (results.length >= limit) break;
  }
  return results;
}

/* ---- Runtime JSON schemas ---- */

export const resourceLinkTargetSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    range: { type: "string", minLength: 1, maxLength: 200 },
    slide: { type: "string", minLength: 1, maxLength: 200 },
    heading: { type: "string", minLength: 1, maxLength: 200 },
    thread: { type: "string", minLength: 1, maxLength: 200 },
    params: { type: "object", additionalProperties: { type: "string", maxLength: 200 } },
  },
};

export const storedResourceLinkSchema: JsonSchema = {
  type: "object",
  required: ["url", "ref"],
  additionalProperties: false,
  properties: {
    url: { type: "string", minLength: 1, maxLength: 2048 },
    ref: resourceRefSchema,
    target: resourceLinkTargetSchema,
  },
};

export const resourceLinkDeclarationSchema: JsonSchema = {
  type: "object",
  required: ["module", "patterns", "types"],
  additionalProperties: false,
  properties: {
    module: { type: "string", minLength: 1, maxLength: 64 },
    patterns: { type: "array", minItems: 1, items: { type: "string", minLength: 1, maxLength: 512 } },
    types: { type: "array", minItems: 1, items: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-zA-Z0-9]*$" } },
    patternTypes: { type: "object", additionalProperties: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-zA-Z0-9]*$" } },
    idParam: { type: "string", minLength: 1, maxLength: 64 },
  },
};

export const resolvedCardSchema: JsonSchema = {
  type: "object",
  required: ["ref", "state"],
  additionalProperties: false,
  properties: {
    ref: resourceRefSchema,
    target: resourceLinkTargetSchema,
    url: { type: "string", minLength: 1, maxLength: 2048 },
    state: { type: "string", enum: [...resolvedCardStates] },
    canRequestAccess: { type: "boolean" },
    kind: { type: "string", enum: [...resolvedCardKinds] },
    name: { type: "string", maxLength: 500 },
    cover: {
      type: "object",
      additionalProperties: false,
      properties: {
        unit: { type: "string", enum: ["sheet", "doc", "slide", "board", "base"] },
        savedAt: { type: "integer", minimum: 0 },
        whole: { type: "boolean" },
        ownBackground: { type: "boolean" },
        image: { type: "string", minLength: 1, maxLength: 2048 },
      },
    },
    owner: {
      type: "object",
      required: ["id", "name", "isCaller"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200 },
        name: { type: "string", maxLength: 200 },
        avatar: { type: "string", maxLength: 2048 },
        isCaller: { type: "boolean" },
      },
    },
    activity: {
      type: "object",
      required: ["savedAt"],
      additionalProperties: false,
      properties: {
        savedAt: { type: "integer", minimum: 0 },
        lastEditorName: { type: "string", maxLength: 200 },
        openedAt: { type: "integer", minimum: 0 },
      },
    },
    reader: {
      type: "object",
      required: ["role", "canShare", "canManage"],
      additionalProperties: false,
      properties: {
        role: { type: "string", enum: [...resolvedCardRoles] },
        canShare: { type: "boolean" },
        canManage: { type: "boolean" },
      },
    },
    grant: {
      type: "object",
      required: ["to"],
      additionalProperties: false,
      properties: {
        to: { type: "string", enum: ["conversation", "members"] },
        role: { type: "string", enum: ["viewer", "commenter", "editor"] },
        count: { type: "integer", minimum: 0 },
      },
    },
    cannotOpen: { type: "integer", minimum: 0 },
    summarize: { type: "boolean" },
    details: { type: "object" },
  },
};
