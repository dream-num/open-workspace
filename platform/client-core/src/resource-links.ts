import {
  extractResourceLinks,
  matchResourceLink,
  type ParsedResourceLink,
  type ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";

/*
 * Client-side registry of module-declared workspace link patterns (LK0; CHAT-129, CHAT-130).
 *
 * Modules declare their patterns in their AppManifest (`resourceLinks`) or register them at startup through
 * `registerResourceLinks`. Composers (such as Chat's) recognize pasted or typed workspace links through this
 * registry without importing any other module.
 */

let declarations: ResourceLinkDeclaration[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeResourceLinks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Registers a module's resource link declaration. Returns a stale-safe disposer. */
export function registerResourceLinks(declaration: ResourceLinkDeclaration): () => void {
  const exists = declarations.some(
    (entry) =>
      entry.module === declaration.module
      && entry.patterns.length === declaration.patterns.length
      && entry.patterns.every((p, i) => p === declaration.patterns[i]),
  );
  if (!exists) {
    declarations = [...declarations, declaration];
    notify();
  }
  return () => {
    const next = declarations.filter((entry) => entry !== declaration);
    if (next.length !== declarations.length) {
      declarations = next;
      notify();
    }
  };
}

/** Clears all registered declarations (used by `install()` and unit tests). */
export function resetResourceLinks(): void {
  if (declarations.length) {
    declarations = [];
    notify();
  }
}

export function getResourceLinkDeclarations(): readonly ResourceLinkDeclaration[] {
  return declarations;
}

function defaultOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
}

/** Matches a single URL against registered workspace resource links. */
export function parseResourceLink(url: string, publicOrigin = defaultOrigin()): ParsedResourceLink | undefined {
  return matchResourceLink(url, publicOrigin, declarations);
}

export const DRIVE_FILE_TYPE = ["drive", "file"].join(".");
export const DRIVE_FOLDER_TYPE = ["drive", "folder"].join(".");
export const OFFICE_LINK_TYPE = ["office", "link"].join(".");
export const DRIVE_FILE_GET_CAP = ["drive", "file", "get"].join(".");
export const isDriveFileCardType = (type: string) => type === DRIVE_FILE_TYPE || type === OFFICE_LINK_TYPE;

/** Extracts up to `limit` (default 5) unique workspace resource links from text or markdown links. */
export function extractWorkspaceLinks(
  text: string,
  options?: { publicOrigin?: string; limit?: number },
): ParsedResourceLink[] {
  return extractResourceLinks(text, options?.publicOrigin ?? defaultOrigin(), declarations, {
    limit: options?.limit,
  });
}
