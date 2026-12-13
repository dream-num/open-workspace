import { WorkspaceError } from "@open-workspace/core/errors";
import {
  INTERFACE_PACK_ID_PATTERN,
  interfaceThemeModes,
  parseInterfaceLayoutPreferences,
  sanitizeInterfaceLayoutPreferences,
  type EffectiveInterface,
  type InstalledInterfaceMeta,
  type InterfaceThemeMode,
} from "@open-workspace/core/interface";
import { token } from "../module.ts";
import type { ConfigContext, ConfigReader } from "./service.ts";
import type { ServerConfigDefinition } from "./values.ts";

/*
 * Interface pack and personal appearance settings (U8; decision 0107, EXT-01, EXT-10):
 *   - `workspace.interface.pack`: installation & organization scopes ONLY (department, group, and user scopes are
 *     explicitly refused so teammates in one organization always see the same workspace layout — AC4).
 *   - `workspace.interface.theme`: user scope (`system | light | dark`).
 *   - `workspace.interface.palette`: organization & user scopes (an organization administrator may set the default
 *     palette and optionally lock it so members cannot override it).
 */

export const interfaceKeys = {
  pack: "workspace.interface.pack",
  theme: "workspace.interface.theme",
  palette: "workspace.interface.palette",
  layout: "workspace.interface.layout",
} as const;

export const isInterfaceKey = (key: string) => key.startsWith("workspace.interface.");

export const PACK_ID_PATTERN = INTERFACE_PACK_ID_PATTERN;

/** Pure-data list of interface packs installed in this deployment, provided by `apps/api/src/server.ts`. */
export const INSTALLED_INTERFACES = token<readonly InstalledInterfaceMeta[]>(
  "workspace.installedInterfaces",
  "pure-data metadata of interface packs installed in this deployment",
);

export const interfaceSettings: ServerConfigDefinition[] = [
  {
    key: interfaceKeys.pack,
    version: 1,
    env: "WORKSPACE_INTERFACE_PACK",
    type: "string",
    default: "google",
    // Strictly installation & organization only: never department, group, or user (AC4, decision 0107).
    scopes: ["installation", "organization"],
    effect: "live",
    label: "Interface pack",
    description: "The layout and visual skin worn by everyone in this organization (for example google or slack). Cannot be overridden below the organization level so collaborators share one workspace layout.",
    normalize(value) {
      const id = String(value).trim().toLowerCase();
      if (!PACK_ID_PATTERN.test(id)) {
        throw new WorkspaceError("invalid_input", `An interface pack id uses lowercase letters, digits and hyphens (got "${id}").`);
      }
      return id;
    },
  },
  {
    key: interfaceKeys.theme,
    version: 1,
    type: "enum",
    options: [...interfaceThemeModes],
    default: "system",
    scopes: ["user"],
    effect: "live",
    label: "Appearance theme",
    description: "Each person's preferred color scheme: system follows the device, light keeps light surfaces, dark keeps dark surfaces.",
  },
  {
    key: interfaceKeys.palette,
    version: 1,
    env: "WORKSPACE_INTERFACE_PALETTE",
    type: "string",
    default: "default",
    scopes: ["organization", "user"],
    effect: "live",
    label: "Color palette",
    description: "The active interface pack's color palette (for example blue, slate, emerald or plum). Organization administrators may set the default and optionally lock it for members.",
    normalize(value) {
      const id = String(value).trim().toLowerCase();
      if (!PACK_ID_PATTERN.test(id)) {
        throw new WorkspaceError("invalid_input", `A color palette id uses lowercase letters, digits and hyphens (got "${id}").`);
      }
      return id;
    },
  },
  {
    key: interfaceKeys.layout,
    version: 1,
    type: "string",
    default: "{}",
    scopes: ["user"],
    effect: "live",
    label: "Personal interface layout",
    description: "Per-pack personal layout preferences serialized as JSON keyed by interface pack id (for example apps pinned to or unpinned from a pack's navigation rail).",
    normalize(value) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(value).trim());
      } catch {
        throw new WorkspaceError("invalid_input", "workspace.interface.layout must be valid JSON.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new WorkspaceError("invalid_input", "workspace.interface.layout must be a JSON object keyed by interface pack id.");
      }
      return JSON.stringify(sanitizeInterfaceLayoutPreferences(parsed));
    },
  },
];

/** Picks a valid installed pack id, falling back to the first installed pack when the configured id is not installed. */
export function resolveInstalledPack(
  configured: string | undefined,
  installed: readonly InstalledInterfaceMeta[],
): InstalledInterfaceMeta | undefined {
  if (!installed.length) return undefined;
  if (configured) {
    const exact = installed.find((entry) => entry.id === configured);
    if (exact) return exact;
  }
  return installed[0];
}

/** Picks a valid palette id for the given pack, falling back to the pack's default palette. */
export function resolvePackPalette(
  configured: string | undefined,
  pack: InstalledInterfaceMeta | undefined,
): string {
  const fallback = pack?.defaultPalette ?? pack?.palettes[0]?.id ?? "default";
  if (!configured || !pack) return fallback;
  return pack.palettes.some((entry) => entry.id === configured) ? configured : fallback;
}

/** Resolves the effective interface pack, theme, palette (plus lock flag), and personal pack layout for an organization and optional user. */
export async function resolveEffectiveInterface(
  reader: ConfigReader,
  installed: readonly InstalledInterfaceMeta[],
  at: ConfigContext,
): Promise<EffectiveInterface> {
  const [packSetting, themeSetting, paletteSetting, layoutSetting] = await Promise.all([
    reader.resolve(interfaceKeys.pack, at),
    reader.resolve(interfaceKeys.theme, at),
    reader.resolve(interfaceKeys.palette, at),
    reader.resolve(interfaceKeys.layout, at),
  ]);
  const packMeta = resolveInstalledPack(typeof packSetting.value === "string" ? packSetting.value : undefined, installed);
  const pack = packMeta?.id ?? (typeof packSetting.value === "string" ? packSetting.value : "google");
  const rawTheme = themeSetting.value;
  const theme: InterfaceThemeMode = rawTheme === "light" || rawTheme === "dark" || rawTheme === "system" ? rawTheme : "system";
  const palette = resolvePackPalette(typeof paletteSetting.value === "string" ? paletteSetting.value : undefined, packMeta);
  const paletteLocked = Boolean(paletteSetting.locked && paletteSetting.locked.by !== "user");
  const layouts = parseInterfaceLayoutPreferences(layoutSetting.value);
  const packLayout = layouts[pack];
  return {
    pack,
    theme,
    palette,
    ...(paletteLocked ? { paletteLocked: true } : {}),
    ...(packLayout ? { layout: packLayout } : {}),
  };
}
