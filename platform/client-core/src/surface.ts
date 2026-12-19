import { ADMIN_CONTEXT_PROVIDER, GENERAL_CONTEXT, type AdminSurfaceContext, type ContentRef, type ContextEnvelope } from "@open-workspace/core/surface";

export { ADMIN_CONTEXT_PROVIDER, type AdminSurfaceContext };

/*
 * What the person has open, for a reader such as Copilot's panel (context protocol, platform/core/src/surface.ts). The
 * frame says which app or file is open; an editor whose session describes its surface (`EditorSession.surface`) says
 * what is selected in it. An app never depends on its reader: it describes, and whoever reads takes the description.
 *
 * The frame provides a surface for every page (`page`), and an open editor one over it (`editor`): the editor's is in
 * front while it is there, whichever was provided last.
 */

/** A surface as the page describes it, without what the reader adds when it captures it. */
export type SurfaceDescription = Omit<ContextEnvelope, "schemaVersion" | "contextId" | "workspaceId" | "capturedAt">;

/** What an editor adds about its own content: what is selected and how to read it. */
export interface EditorSurface {
  /** The provider's id, <module>.<surface>, such as the sheets editor's office.sheet. */
  providerId: string;
  selection?: unknown;
  viewState?: unknown;
  /** Content a reader may ask for, read from the open file through a capability. */
  contentRefs?: Omit<ContentRef, "resource">[];
}

/** A provider's id, `<module>.<surface>`, from its two parts. */
export const providerId = (module: string, surface: string) => `${module}.${surface}`;

/** Content a reader may read with its own permission: the capability that reads it, its input, and what it is. */
export const capability = (id: string, input: Record<string, unknown>, description: string): Omit<ContentRef, "resource"> => ({ capability: id, input, description });

type Provider = () => SurfaceDescription;
const levels = { page: 0, section: 1, editor: 2, focus: 3 } as const;
const providers: { provider: Provider; level: number; visit: symbol; insertDraft?: (text: string) => boolean }[] = [];
const listeners = new Set<() => void>();
let generation = 0;
const changed = () => { generation += 1; for (const listener of listeners) listener(); };

/** Makes `provider` the surface in front until the function it answers is called. */
export function provideSurface(provider: Provider, level: keyof typeof levels = "page", insertDraft?: (text: string) => boolean): () => void {
  const entry = { provider, level: levels[level], visit: Symbol(), insertDraft };
  // Kept in order of level, the latest last among equals, so the one in front is the last.
  const at = providers.findIndex((other) => other.level > entry.level);
  providers.splice(at < 0 ? providers.length : at, 0, entry);
  changed();
  return () => {
    const at = providers.indexOf(entry);
    if (at >= 0) providers.splice(at, 1);
    changed();
  };
}

/** The surface in front, as it is now. Without any, the general one of a page nobody described. */
export function describeSurface(): SurfaceDescription {
  const top = providers.at(-1);
  if (!top) return { moduleId: "workspace", surfaceId: "#/", resources: [], providerId: GENERAL_CONTEXT };
  try {
    return top.provider();
  } catch {
    // A provider that cannot answer, as an editor still loading, leaves the general description of the same page.
    const below = providers.at(-2)?.provider;
    if (below) {
      try { return below(); } catch { /* fall through to default surface */ }
    }
    return { moduleId: "workspace", surfaceId: "#/", resources: [], providerId: GENERAL_CONTEXT };
  }
}

/** Called whenever the surface in front changes: another page, another file. Answers the function that stops it. */
export function watchSurface(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A number that changes with the surface in front, for a component to follow. */
export const surfaceGeneration = () => generation;

/** A handle to this visit's composer. It carries no text or person identifiers. */
export function surfaceDraftTarget(): symbol | undefined {
  const current = providers.at(-1);
  return current?.insertDraft ? current.visit : undefined;
}

/** Insert only after the person chooses an answer and the same composer is still in front. */
export function insertSurfaceDraft(visit: symbol, text: string): boolean {
  const current = providers.at(-1);
  return current?.visit === visit && current.insertDraft?.(text) === true;
}

/**
 * Publishes structured Admin console context (BP63 O.5) onto the active surface protocol so Copilot
 * automatically receives the current Admin page, selected setting/source/lock, incident, alert,
 * user, group, department, or role.
 */
export function provideAdminSurface(
  adminContext: AdminSurfaceContext,
  surfaceId?: string,
  level: "section" | "editor" | "focus" = "editor",
): () => void {
  const resolvedSurfaceId = surfaceId ?? (typeof window !== "undefined" ? (window.location.hash || "#/admin") : "#/admin");
  return provideSurface(() => ({
    moduleId: "admin",
    surfaceId: resolvedSurfaceId,
    resources: [],
    providerId: ADMIN_CONTEXT_PROVIDER,
    viewState: adminContext,
    adminContext,
    extensions: { admin: adminContext },
  }), level);
}

let secretaryFocusRelease: (() => void) | undefined;
type SecretaryPrompt = string | { starter: string; projects?: { id: string; title: string; linkedSince?: number }[] } | { summarize: { id: string; name: string; kind: string }; prompt: string };
let secretaryPrompt: SecretaryPrompt | undefined;
let panelOpener: ((id: string) => void) | undefined;
const secretaryListeners = new Set<() => void>();
let hashListenerBound = false;

/** Registers the UI side-panel opener so pure-TS surface callers need not import TSX modules. */
export function registerPanelOpener(opener: (id: string) => void): void {
  panelOpener = opener;
}

/** Removes any item-specific Admin focus set by "Ask the secretary". */
export function clearSecretaryFocus(): void {
  if (secretaryFocusRelease) {
    const release = secretaryFocusRelease;
    secretaryFocusRelease = undefined;
    release();
  }
}

/**
 * Opens the Copilot secretary panel with an Admin item or Attention item's full `ContextEnvelope`
 * pre-attached and an optional prompt pre-filled in the composer (BP63 O.5, BP62 K.5).
 */
export function askSecretary(options: (
  | { adminContext: AdminSurfaceContext; surfaceId?: string }
  | { surface: SurfaceDescription }
) & { prompt?: string }): void {
  if (!hashListenerBound && typeof window !== "undefined") {
    hashListenerBound = true;
    window.addEventListener("hashchange", clearSecretaryFocus);
  }
  clearSecretaryFocus();
  secretaryFocusRelease = "adminContext" in options
    ? provideAdminSurface(options.adminContext, options.surfaceId, "focus")
    : provideSurface(() => options.surface, "focus");
  focusSecretaryComposer(options.prompt);
}

/** A starter fills an empty draft. Explicit questions from askSecretary replace the draft. */
export function focusSecretaryComposer(prompt: SecretaryPrompt = ""): void {
  secretaryPrompt = prompt;
  for (const listener of secretaryListeners) listener();
  panelOpener?.("copilot");
}

/** Returns and clears any pending prompt passed by `askSecretary`. */
export function consumeSecretaryPrompt(): SecretaryPrompt | undefined {
  const next = secretaryPrompt;
  secretaryPrompt = undefined;
  return next;
}

/** Notifies Copilot whenever `askSecretary` attaches a new Admin item or prompt. */
export function watchSecretaryRequests(listener: () => void): () => void {
  secretaryListeners.add(listener);
  return () => secretaryListeners.delete(listener);
}
