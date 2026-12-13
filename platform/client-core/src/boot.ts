import { sanitizePackLayout, type EffectiveInterface, type InterfacePackLayout, type InterfaceThemeMode } from "@open-workspace/core/interface";
import {
  applyLayout, applyPalette, applyThemeMode, currentPack, installPack, packDescriptor, registerInstalledPacks, syncThemeColor,
  type PackDescriptor,
} from "./interface.ts";
import { serverStatus } from "./server.ts";

/*
 * O(1) lazy interface pack boot, org-scoped cache, stale-cache self-healing, timeout fallback, and cross-tab
 * appearance synchronization (U8-2, U8-6; AC10, AC17; decision 0107).
 */

const CACHE_LAST_PACK = "ow.interface.pack";
const CACHE_LAST_ORG = "ow.interface.org";
const CACHE_ORG_PREFIX = "ow.interface.pack.";
const CACHE_THEME = "ow.interface.theme";
const CACHE_PALETTE_PREFIX = "ow.interface.palette.";
const CACHE_LAST_PALETTE = "ow.interface.palette";
const CACHE_LAYOUT_PREFIX = "ow.interface.layout.";
const BROADCAST_CHANNEL = "ow.interface.appearance";

/** Timeout before falling back to the first installed pack or platform own frames so broken assets never white-screen. */
export const PACK_LOAD_TIMEOUT_MS = 4_000;

let activeOrgScope: string | undefined;
let activePackId: string | undefined;
let appearanceChannel: BroadcastChannel | undefined;
let syncWired = false;

function storageGet(key: string): string | undefined {
  try { return localStorage.getItem(key) ?? undefined; } catch { return undefined; }
}
function storageSet(key: string, value: string | undefined): void {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* Private mode or storage quota full: fall back silently. */ }
}

/** Resolves a valid pack id from the installed allowlist, self-healing any stale or uninstalled cached id (AC17). */
export function resolveInstalledPackId(
  requested: string | undefined,
  descriptors: readonly PackDescriptor[],
): string | undefined {
  if (descriptors.length === 0) return undefined;
  if (requested && descriptors.some((entry) => entry.id === requested)) return requested;
  return descriptors[0].id;
}

/** Reads the cached pack id for the current (or last) organization, self-healed against installed descriptors; `undefined` on a cold visit. */
export function readCachedPack(descriptors: readonly PackDescriptor[], orgId?: string): string | undefined {
  const scope = orgId ?? storageGet(CACHE_LAST_ORG);
  const raw = (scope ? storageGet(`${CACHE_ORG_PREFIX}${scope}`) : undefined) ?? storageGet(CACHE_LAST_PACK);
  if (!raw) return undefined;
  const resolved = resolveInstalledPackId(raw, descriptors);
  // Self-heal stale cache entries (for example when a deployment uninstalled a pack).
  if (resolved && raw !== resolved) {
    storageSet(CACHE_LAST_PACK, resolved);
    if (scope) storageSet(`${CACHE_ORG_PREFIX}${scope}`, resolved);
  }
  return resolved;
}

/** Reads the cached personal theme mode (`system | light | dark`). */
export function readCachedTheme(): InterfaceThemeMode {
  const raw = storageGet(CACHE_THEME);
  return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
}

/** Reads the cached palette for the current (or last) organization. */
export function readCachedPalette(orgId?: string): string | undefined {
  const scope = orgId ?? storageGet(CACHE_LAST_ORG);
  return (scope ? storageGet(`${CACHE_PALETTE_PREFIX}${scope}`) : undefined) ?? storageGet(CACHE_LAST_PALETTE);
}

/** Reads the cached per-pack personal layout override (for instant zero-flicker rail hydration). */
export function readCachedLayout(packId: string): InterfacePackLayout | undefined {
  const raw = storageGet(`${CACHE_LAYOUT_PREFIX}${packId}`);
  if (!raw) return undefined;
  try {
    return sanitizePackLayout(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Persists a per-pack personal layout override to localStorage, applies it immediately, and syncs sibling tabs. */
export function persistLocalLayout(packId: string, layout: InterfacePackLayout | undefined): void {
  const clean = sanitizePackLayout(layout);
  storageSet(`${CACHE_LAYOUT_PREFIX}${packId}`, clean ? JSON.stringify(clean) : undefined);
  if ((currentPack()?.id ?? activePackId) === packId) {
    applyLayout(clean);
  }
  try {
    appearanceChannel?.postMessage({ layoutPack: packId, layout: clean ?? null });
  } catch { /* BroadcastChannel unavailable */ }
}

/** Persists personal theme and/or palette to localStorage and broadcasts to sibling tabs immediately (AC17). */
export function persistLocalAppearance(
  change: { theme?: InterfaceThemeMode; palette?: string; orgId?: string },
): void {
  const scope = change.orgId ?? activeOrgScope ?? storageGet(CACHE_LAST_ORG);
  if (change.theme) {
    storageSet(CACHE_THEME, change.theme);
    applyThemeMode(change.theme);
  }
  if (change.palette !== undefined) {
    storageSet(CACHE_LAST_PALETTE, change.palette);
    if (scope) storageSet(`${CACHE_PALETTE_PREFIX}${scope}`, change.palette);
    applyPalette(change.palette);
  }
  try {
    appearanceChannel?.postMessage({ theme: change.theme, palette: change.palette, orgId: scope });
  } catch { /* BroadcastChannel unavailable */ }
}

/** Persists the organization's pack into org-scoped localStorage cache for instant zero-waterfall next load. */
export function persistOrgPack(packId: string, orgId?: string): void {
  storageSet(CACHE_LAST_PACK, packId);
  if (orgId) {
    activeOrgScope = orgId;
    storageSet(CACHE_LAST_ORG, orgId);
    storageSet(`${CACHE_ORG_PREFIX}${orgId}`, packId);
  }
}

function wireMultiTabSync(): void {
  if (syncWired || typeof window === "undefined") return;
  syncWired = true;
  if (typeof BroadcastChannel === "function") {
    appearanceChannel = new BroadcastChannel(BROADCAST_CHANNEL);
    appearanceChannel.onmessage = (event: MessageEvent<{ theme?: InterfaceThemeMode; palette?: string; orgId?: string; layoutPack?: string; layout?: InterfacePackLayout | null }>) => {
      const data = event.data;
      if (!data) return;
      if (data.theme) applyThemeMode(data.theme);
      if (data.palette !== undefined && (!data.orgId || !activeOrgScope || data.orgId === activeOrgScope)) {
        applyPalette(data.palette);
      }
      if (data.layoutPack && data.layoutPack === (currentPack()?.id ?? activePackId)) {
        applyLayout(data.layout ? sanitizePackLayout(data.layout) : undefined);
      }
    };
  }
  window.addEventListener("storage", (event) => {
    const mounted = currentPack()?.id ?? activePackId;
    if (event.key === CACHE_THEME && (event.newValue === "system" || event.newValue === "light" || event.newValue === "dark")) {
      applyThemeMode(event.newValue);
    } else if (event.key === CACHE_LAST_PALETTE || (activeOrgScope && event.key === `${CACHE_PALETTE_PREFIX}${activeOrgScope}`)) {
      if (event.newValue) applyPalette(event.newValue);
    } else if (mounted && event.key === `${CACHE_LAYOUT_PREFIX}${mounted}`) {
      applyLayout(event.newValue ? readCachedLayout(mounted) : undefined);
    }
  });
}

async function loadWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Interface pack load timed out after ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function prunePreloadedPackCss(activeId: string): void {
  if (typeof document === "undefined") return;
  for (const link of document.querySelectorAll<HTMLLinkElement>("link[data-ow-pack-css]")) {
    if (link.getAttribute("data-ow-pack-css") !== activeId) link.remove();
  }
}

/**
 * Loads and installs a pack descriptor with timeout + safe fallback to the first installed pack (or platform own
 * frames if every descriptor fails). Never rejects, so a transient asset outage cannot white-screen the workspace.
 */
export async function loadAndInstallPack(
  targetId: string | undefined,
  descriptors: readonly PackDescriptor[],
  timeoutMs = PACK_LOAD_TIMEOUT_MS,
): Promise<string | undefined> {
  const primaryId = resolveInstalledPackId(targetId, descriptors);
  const candidates = [
    ...(primaryId ? descriptors.filter((entry) => entry.id === primaryId) : []),
    ...descriptors.filter((entry) => entry.id !== primaryId),
  ];
  for (const descriptor of candidates) {
    try {
      const loaded = await loadWithTimeout(descriptor.load(), timeoutMs);
      if (installPack(loaded.pack)) {
        prunePreloadedPackCss(descriptor.id);
        activePackId = descriptor.id;
        syncThemeColor();
        return descriptor.id;
      }
    } catch (error) {
      console.error(`Failed to load interface pack "${descriptor.id}"; falling back.`, error);
    }
  }
  return undefined;
}

/**
 * Resolves the initial pack id before React mounts:
 *   1. Explicit URL query `?pack=<id>` or build-time `VITE_INTERFACE_PACK` (dev/E2E/offline testing)
 *   2. Deployment default from existing unauthenticated `GET /workspace-api/server` (`status.interface.pack`) when no
 *      org cache exists yet (or when deployment override is set)
 *   3. Org-scoped localStorage cache (self-healed against installed descriptors)
 *   4. First installed pack
 */
export async function bootInterfacePack(
  descriptors: readonly PackDescriptor[],
  options?: { overridePack?: string; timeoutMs?: number },
): Promise<string | undefined> {
  registerInstalledPacks(descriptors);
  wireMultiTabSync();

  const queryPack = typeof location !== "undefined"
    ? new URLSearchParams(location.search).get("pack") ?? undefined
    : undefined;
  const cachedPack = readCachedPack(descriptors);
  const explicit = options?.overridePack || queryPack;

  // Read cached personal theme right away (zero flash).
  const root = typeof document !== "undefined" ? document.documentElement : undefined;
  const hasFixedEmbedTheme = Boolean(root?.hasAttribute("data-embed-theme"));
  if (!hasFixedEmbedTheme) {
    applyThemeMode(readCachedTheme(), root);
  }

  // On a cold visit (no cached pack), read the deployment default pack from existing GET /workspace-api/server
  // (zero extra endpoints). Warm reloads skip the network wait entirely and reconcile asynchronously on session load.
  let chosen = explicit ?? cachedPack;
  if (!explicit && !cachedPack) {
    const status = await serverStatus().catch(() => undefined);
    const serverPack = status?.interface?.pack;
    if (serverPack && descriptors.some((entry) => entry.id === serverPack)) {
      chosen = serverPack;
    }
  }

  const installedId = await loadAndInstallPack(chosen, descriptors, options?.timeoutMs ?? PACK_LOAD_TIMEOUT_MS);
  if (installedId) {
    // Only overwrite cache if no explicit ephemeral query override was supplied.
    if (!queryPack) storageSet(CACHE_LAST_PACK, installedId);
    const cachedPalette = readCachedPalette();
    applyPalette(cachedPalette ?? packDescriptor(installedId)?.defaultPalette, { root });
    applyLayout(readCachedLayout(installedId));
  }
  return installedId;
}

/**
 * Reconciles the booted page with the signed-in session's authoritative `session.interface` (called when session loads
 * or after `switchWorkspace`). Updates org-scoped cache, applies theme/palette in place, and reloads cleanly if the
 * active organization wears a different installed pack than the one currently mounted (AC2, AC17).
 */
export function reconcileSessionInterface(
  orgId: string | undefined,
  effective: EffectiveInterface | undefined,
): boolean {
  if (!effective) return false;
  const target = packDescriptor(effective.pack)?.id;
  if (target) persistOrgPack(target, orgId);
  if (effective.theme) {
    storageSet(CACHE_THEME, effective.theme);
    applyThemeMode(effective.theme);
  }
  if (effective.palette) {
    storageSet(CACHE_LAST_PALETTE, effective.palette);
    if (orgId) storageSet(`${CACHE_PALETTE_PREFIX}${orgId}`, effective.palette);
    applyPalette(effective.palette, { locked: Boolean(effective.paletteLocked) });
  }
  const mounted = currentPack()?.id ?? activePackId;
  const resolvedPack = target ?? effective.pack;
  if (resolvedPack) {
    const cleanLayout = sanitizePackLayout(effective.layout);
    storageSet(`${CACHE_LAYOUT_PREFIX}${resolvedPack}`, cleanLayout ? JSON.stringify(cleanLayout) : undefined);
    if (mounted === resolvedPack) applyLayout(cleanLayout);
  }
  const queryPack = typeof location !== "undefined" ? new URLSearchParams(location.search).get("pack") : null;
  if (target && mounted && target !== mounted && !queryPack) {
    location.reload();
    return true;
  }
  return false;
}
