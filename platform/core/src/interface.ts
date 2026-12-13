/*
 * Shared interface pack & appearance contracts between page and server (U8, decision 0107).
 * Pure data and types only — no DOM, no React, no client imports — so both the browser and the
 * server (and future GPUI / iOS SwiftUI / Android Compose clients) read the same shape.
 */

export type InterfaceThemeMode = "system" | "light" | "dark";

export const interfaceThemeModes: readonly InterfaceThemeMode[] = ["system", "light", "dark"];
export const INTERFACE_CHANGED_EVENT = "admin.interface.changed";
export const CHAT_MESSAGE_PRESENTATION = "chat.message";
export const INTERFACE_PACK_ID_PATTERN = /^[a-z0-9-]+$/;

const MAX_LAYOUT_PACKS = 16;
const MAX_LAYOUT_APPS = 40;

/** One curated color palette offered by an interface pack (e.g. Slack's blue, slate, emerald, plum). */
export interface InterfacePaletteMeta {
  readonly id: string;
  readonly label: string;
  readonly swatch: string;
  readonly darkSwatch?: string;
}

/** Pure-data metadata for an installed interface pack, emitted by `scripts/modules.mjs`. */
export interface InstalledInterfaceMeta {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly translations?: Readonly<Record<string, { readonly name?: string; readonly description?: string }>>;
  readonly defaultPalette: string;
  readonly palettes: readonly InterfacePaletteMeta[];
  readonly themeColor: { readonly light: string; readonly dark: string };
}

/**
 * Per-pack personal layout overrides (e.g. apps pinned to or unpinned from a pack's persistent navigation rail).
 * Keyed by interface pack id in `InterfaceLayoutPreferences` so each pack (Slack, MS365, Feishu, GPUI, mobile)
 * stores its own independent personal layout without interfering with other packs.
 */
export interface InterfacePackLayout {
  readonly pinnedApps?: readonly string[];
  readonly hiddenApps?: readonly string[];
}

/** Personal layout preferences keyed by interface pack id. */
export type InterfaceLayoutPreferences = Readonly<Record<string, InterfacePackLayout>>;

/** The effective interface pack and appearance resolved for a signed-in person in an organization. */
export interface EffectiveInterface {
  readonly pack: string;
  readonly theme: InterfaceThemeMode;
  readonly palette: string;
  readonly paletteLocked?: boolean;
  readonly layout?: InterfacePackLayout;
}

function sanitizeAppIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim().toLowerCase();
    if (!id || !INTERFACE_PACK_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= MAX_LAYOUT_APPS) break;
  }
  return result;
}

/** Canonicalizes one pack's personal layout override; returns `undefined` when empty (factory default). */
export function sanitizePackLayout(raw: unknown): InterfacePackLayout | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as { pinnedApps?: unknown; hiddenApps?: unknown };
  const pinned = sanitizeAppIdList(record.pinnedApps);
  const pinnedSet = new Set(pinned);
  const hidden = sanitizeAppIdList(record.hiddenApps).filter((id) => !pinnedSet.has(id));
  if (pinned.length === 0 && hidden.length === 0) return undefined;
  return {
    ...(pinned.length ? { pinnedApps: pinned } : {}),
    ...(hidden.length ? { hiddenApps: hidden } : {}),
  };
}

/** Canonicalizes a map of per-pack personal layout overrides, discarding invalid pack keys and empty entries. */
export function sanitizeInterfaceLayoutPreferences(raw: unknown): InterfaceLayoutPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, InterfacePackLayout> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const packId = key.trim().toLowerCase();
    if (!INTERFACE_PACK_ID_PATTERN.test(packId)) continue;
    const clean = sanitizePackLayout(value);
    if (!clean) continue;
    result[packId] = clean;
    count += 1;
    if (count >= MAX_LAYOUT_PACKS) break;
  }
  return result;
}

/** Parses a JSON-serialized `workspace.interface.layout` string (or raw object) safely into canonical preferences. */
export function parseInterfaceLayoutPreferences(raw: unknown): InterfaceLayoutPreferences {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}") return {};
    try {
      return sanitizeInterfaceLayoutPreferences(JSON.parse(trimmed));
    } catch {
      return {};
    }
  }
  return sanitizeInterfaceLayoutPreferences(raw);
}
