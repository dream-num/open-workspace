import type { InstalledInterfaceMeta, InterfacePackLayout, InterfacePaletteMeta, InterfaceThemeMode } from "@open-workspace/core/interface";
import { createContext, useContext, useSyncExternalStore, type ComponentType } from "react";
import type { CommandCatalog, EditorArrangement } from "./ui/arrange";
import type { AppShellProps, EditorFrameProps, HomeFrameProps, PageSurfaceProps, ShellBarFrameProps } from "./frames/places";
import type { NavigationArrangement, NavigationEntry, NavigationPlace } from "./navigation";
import type { IconComponent } from "./ui/symbol";

/*
 * What an interface pack is built against (U2, docs/design/interface.md, section 2; U6/U8,
 * docs/design/interface-packs.md). A pack decides how the workspace looks and where its commands sit, and nothing else:
 * it defines no command, grants no permission and calls no server.
 */

/** The version of this contract. A pack names the one it was built for and is refused at start if it differs. */
export const INTERFACE_CONTRACT = 1;

/**
 * The parts of a skin that load on demand with the component that uses them rather than with the first page:
 * the editor shell, the Share dialog, the people and recipient pickers and cards, the side panels, the embedded
 * pages, voice input, and knowledge search.
 */
export type SkinPart = "editor" | "sharing" | "people" | "panels" | "embed" | "voice" | "knowledge";

/** Static capabilities declared by an interface pack so the platform avoids duplicating chrome or styling hints. */
export interface InterfacePackCapabilities {
  /** Whether the pack's EditorFrame renders its own workspace places (`panels`, `account`) rather than the outer AppShell. Defaults to `true`. */
  fileFrameOwnsWorkspacePlaces?: boolean;
  /** How app icons render on a persistent workspace rail (`"monochrome"` on colored/dark chrome rails). */
  railIconStyle?: "product" | "monochrome";
  /** Whether the pack renders persistent outer workspace chrome (`topBar` / `rail`) around routes. */
  persistentChrome?: boolean;
  /** How the workspace apps launcher renders its entries ("grid" waffle vs "list" overflow menu for rail layouts). */
  launcherStyle?: "grid" | "list";
  /** Keep the working tab open when following full-page links from the workspace launcher. */
  launcherNewTab?: boolean;
  /** Optional default start page app id (for example `"chat"`) when arriving at bare root `""` with no explicit org/group/personal start-page policy. */
  defaultStartPage?: string;
  /** Where a page's primary sidebar creation action sits ("fab" at top of sidebar in Google; "header" as a compact icon button beside the sidebar title in Slack). */
  sidebarActionStyle?: "fab" | "header";
  /** Whether the pack's persistent navigation rail supports user-customizable pinned/unpinned apps stored per pack. */
  pinnableRail?: boolean;
}

/** One built-in color palette offered by an interface pack (`:root[data-palette="<id>"]`). */
export type InterfacePalette = InterfacePaletteMeta;

/** Tiny descriptor emitted into `apps/web/src/interfaces.ts` for O(1) lazy pack loading (U8). */
export interface PackDescriptor extends InstalledInterfaceMeta {
  /** Static preview URL for Admin › Account › Interface. */
  readonly preview?: string;
  /** Dynamic loader fetching only this pack's CSS, fonts, frames, and arrangements on demand. */
  readonly load: () => Promise<{ pack: InterfacePack }>;
}

export interface InterfacePack {
  /** A short lowercase pack identifier. */
  id: string;
  /** What the pack is called where packs are offered. A name, not a message: a pack brings no texts of its own. */
  name: string;
  version: string;
  /** The `INTERFACE_CONTRACT` it was built for. */
  contract: number;
  /** The product reference where its measures are recorded (for example `docs/ui/`). */
  reference: string;
  /**
   * The token set's custom properties and contexts, loaded as a stylesheet before the first page (`tokens.css`)
   * so nothing waits for a script to have a color.
   */
  tokens: { stylesheet: string; contexts: Record<string, readonly string[]> };
  /**
   * The stylesheets over the components' class names (`skinClasses` in skin.ts). `stylesheets` are loaded by the
   * pack bundle after the client core's `base.css`. `parts` load lazily alongside the chunk of the component that
   * uses them, so the first page carries only what it needs.
   */
  skin?: {
    stylesheets: readonly string[];
    parts?: Partial<Record<SkinPart, () => Promise<unknown>>>;
  };
  /**
   * The pack's icon set declaration and optional per-symbol overrides. The platform ships Material Symbols Outlined
   * (weight 400, optical sizes 20/24/48); another pack can resolve overrides by symbol name without modifying modules.
   */
  icons?: {
    family: string;
    style: "outlined" | "rounded" | "sharp";
    weight: number;
    opticalSizes: readonly number[];
    /** Product artwork keyed by app id. Each color has a matching app-<id> symbol in the sprite. */
    products?: { sprite: string; colors: Readonly<Partial<Record<string, string>>>; panelSymbols?: Readonly<Partial<Record<string, string>>> };
    resolve?: (name: string) => IconComponent | undefined;
  };
  /** Capabilities describing how the pack's outer shell and file frames divide workspace places. */
  capabilities?: InterfacePackCapabilities;
  /** Optional built-in color palettes selectable via `data-palette`. */
  palettes?: readonly InterfacePalette[];
  /** Default palette id when none is chosen by the organization or user. */
  defaultPalette?: string;
  /** Browser address-bar theme colors per resolved theme mode. */
  themeColor?: { readonly light: string; readonly dark: string };
  /** Module presentation options supplied by the pack (keyed by module option id). */
  presentation?: Readonly<Record<string, string>>;
  /** Optional static preview image URL displayed in Admin › Account › Interface. */
  preview?: string;
  frames?: {
    appShell?: ComponentType<AppShellProps>;
    pageSurface?: ComponentType<PageSurfaceProps>;
    bar?: ComponentType<ShellBarFrameProps>;
    editor?: ComponentType<EditorFrameProps>;
    home?: ComponentType<HomeFrameProps>;
  };
  arrange?: {
    editor?(kind: string, commands: CommandCatalog<unknown>, own: EditorArrangement): EditorArrangement | undefined;
    navigation?(place: NavigationPlace, entries: readonly NavigationEntry[], own: NavigationArrangement): NavigationArrangement | undefined;
  };
}

// ---------------------------------------------------------------------------
// Installed pack descriptors (registered once by apps/web from generated interfaces.ts)
// ---------------------------------------------------------------------------

let descriptors: readonly PackDescriptor[] = [];

export function registerInstalledPacks(packs: readonly PackDescriptor[]): void {
  descriptors = packs;
}

export const installedPackDescriptors = (): readonly PackDescriptor[] => descriptors;

export const packDescriptor = (id: string | undefined): PackDescriptor | undefined =>
  id ? descriptors.find((entry) => entry.id === id) : undefined;

// ---------------------------------------------------------------------------
// Module presentation option registry (U8-5, AC7)
// ---------------------------------------------------------------------------

interface PresentationDeclaration {
  readonly allowed: readonly string[];
  readonly defaultValue: string;
}

const presentationOptions = new Map<string, PresentationDeclaration>();
const packListeners = new Set<() => void>();
let packVersion = 0;

function notifyPackChange() {
  packVersion += 1;
  for (const listener of packListeners) listener();
}

/**
 * Declares a module presentation option (U8-5). Modules register allowed values and a default; an interface pack may
 * choose one of the declared values in `pack.presentation`. Undeclared values are refused when the pack installs.
 */
export function registerPresentationOption(id: string, allowed: readonly string[], defaultValue: string): void {
  if (!allowed.includes(defaultValue)) {
    throw new Error(`Presentation option "${id}" default "${defaultValue}" is not in allowed values [${allowed.join(", ")}].`);
  }
  presentationOptions.set(id, { allowed: [...allowed], defaultValue });
  // If a pack was installed before a lazy module registered its option, validate it now and warn if invalid.
  if (installed?.presentation && Object.hasOwn(installed.presentation, id)) {
    const value = installed.presentation[id];
    if (!allowed.includes(value)) {
      console.error(`Interface pack "${installed.id}" supplied undeclared presentation "${id}=${value}" (allowed: ${allowed.join(", ")}). Falling back to "${defaultValue}".`);
    }
  }
  notifyPackChange();
}

/** Validates a pack's declared `presentation` map against all currently registered module presentation options. */
export function validatePackPresentation(pack: InterfacePack): string | undefined {
  if (!pack.presentation) return undefined;
  for (const [id, value] of Object.entries(pack.presentation)) {
    const declared = presentationOptions.get(id);
    if (!declared) continue;
    if (!declared.allowed.includes(value)) {
      return `The interface pack "${pack.id}" set presentation "${id}" to "${value}", which is not among [${declared.allowed.join(", ")}].`;
    }
  }
  return undefined;
}

/** Reads the active value for a registered presentation option (or `fallback` if unregistered). */
export function presentationValue(id: string, fallback = ""): string {
  const declared = presentationOptions.get(id);
  const raw = installed?.presentation?.[id];
  if (declared) {
    return raw !== undefined && declared.allowed.includes(raw) ? raw : declared.defaultValue;
  }
  return raw ?? fallback;
}

/** React hook returning the active value for a module presentation option. */
export function usePresentation(id: string, fallback = ""): string {
  return useSyncExternalStore(
    (listener) => {
      packListeners.add(listener);
      return () => { packListeners.delete(listener); };
    },
    () => presentationValue(id, fallback),
    () => presentationValue(id, fallback),
  );
}

// ---------------------------------------------------------------------------
// Active pack installation & lazy skin parts
// ---------------------------------------------------------------------------

let installed: InterfacePack | undefined;
const requestedParts = new Set<SkinPart>();
const loadedParts = new WeakMap<InterfacePack, Map<SkinPart, Promise<void>>>();

/** Why a pack cannot be installed, or `undefined` when it can. */
export function refusal(pack: InterfacePack): string | undefined {
  if (!pack.id) return "An interface pack needs an id.";
  if (pack.contract !== INTERFACE_CONTRACT) {
    return `The interface pack "${pack.id}" was built for contract ${pack.contract}; this workspace offers contract ${INTERFACE_CONTRACT}.`;
  }
  return validatePackPresentation(pack);
}

/**
 * Loads one part of the installed pack's skin, at most once per pack. Called beside a lazy component's `import()`
 * or when a component module evaluates; a part requested before `installPack` runs is loaded as soon as a pack is
 * installed.
 */
export function loadSkinPart(part: SkinPart): Promise<void> {
  requestedParts.add(part);
  const pack = installed;
  if (!pack) return Promise.resolve();
  const loader = pack.skin?.parts?.[part];
  if (!loader) return Promise.resolve();
  let cache = loadedParts.get(pack);
  if (!cache) {
    cache = new Map();
    loadedParts.set(pack, cache);
  }
  let pending = cache.get(part);
  if (!pending) {
    pending = Promise.resolve().then(loader).then(() => undefined, (error) => {
      cache.delete(part);
      console.error(`The interface pack "${pack.id}" could not load skin part "${part}".`, error);
    });
    cache.set(part, pending);
  }
  return pending;
}

/**
 * Installs the page's interface pack, before the first page draws. A pack built for another contract or carrying an
 * undeclared presentation option is refused with the reason, and the page keeps the platform's own frames and
 * arrangements; the call says whether it was installed.
 */
export function installPack(pack: InterfacePack): boolean {
  const reason = refusal(pack);
  if (reason) {
    console.error(reason);
    return false;
  }
  installed = pack;
  for (const part of requestedParts) void loadSkinPart(part);
  notifyPackChange();
  return true;
}

// ---------------------------------------------------------------------------
// Theme mode (`system | light | dark`), palette (`data-palette`), `theme-color`, and `color-scheme`
// ---------------------------------------------------------------------------

export interface AppearanceSnapshot {
  readonly theme: InterfaceThemeMode;
  readonly resolvedTheme: "light" | "dark";
  readonly palette: string;
  readonly paletteLocked: boolean;
  readonly layout?: InterfacePackLayout;
}

let activeThemeMode: InterfaceThemeMode = "system";
let activeResolvedTheme: "light" | "dark" = "light";
let activePalette = "default";
let activePaletteLocked = false;
let activeLayout: InterfacePackLayout | undefined;
let appearanceSnapshot: AppearanceSnapshot = {
  theme: activeThemeMode,
  resolvedTheme: activeResolvedTheme,
  palette: activePalette,
  paletteLocked: activePaletteLocked,
};
const appearanceListeners = new Set<() => void>();
let systemMediaQuery: MediaQueryList | undefined;
let systemMediaListener: (() => void) | undefined;

function emitAppearance() {
  appearanceSnapshot = {
    theme: activeThemeMode,
    resolvedTheme: activeResolvedTheme,
    palette: activePalette,
    paletteLocked: activePaletteLocked,
    ...(activeLayout ? { layout: activeLayout } : {}),
  };
  for (const listener of appearanceListeners) listener();
}

export function subscribeAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener);
  return () => { appearanceListeners.delete(listener); };
}

export const currentAppearance = (): AppearanceSnapshot => appearanceSnapshot;

export function useAppearance(): AppearanceSnapshot {
  return useSyncExternalStore(subscribeAppearance, currentAppearance, currentAppearance);
}

/** Synchronizes `<meta name="theme-color">` and `:root` `color-scheme` with the active pack, theme, and palette. */
export function syncThemeColor(root: HTMLElement | undefined = typeof document !== "undefined" ? document.documentElement : undefined): void {
  if (!root || typeof document === "undefined") return;
  const resolved = root.dataset.theme === "dark" ? "dark" : "light";
  root.style.colorScheme = resolved;
  const desc = packDescriptor(installed?.id);
  const colors = installed?.themeColor ?? desc?.themeColor;
  const selectedPalette = (installed?.palettes ?? desc?.palettes)?.find((entry) => entry.id === activePalette);
  // Prefer pack chrome swatch for multi-palette packs when set, else pack themeColor.
  const fallback = colors?.[resolved] ?? (resolved === "dark" ? "#131314" : "#f8fafd");
  const color = selectedPalette && (installed?.palettes?.length ?? desc?.palettes?.length ?? 0) > 1
    ? (resolved === "dark" ? (selectedPalette.darkSwatch ?? fallback) : selectedPalette.swatch)
    : fallback;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head?.appendChild(meta);
  }
  meta.content = color;
}

/** Applies `system`, `light`, or `dark` theme mode without remounting any React tree or editor. */
export function applyThemeMode(mode: InterfaceThemeMode, root: HTMLElement | undefined = typeof document !== "undefined" ? document.documentElement : undefined): void {
  activeThemeMode = mode;
  if (systemMediaQuery && systemMediaListener) {
    systemMediaQuery.removeEventListener("change", systemMediaListener);
    systemMediaQuery = undefined;
    systemMediaListener = undefined;
  }
  const setResolved = (resolved: "light" | "dark") => {
    activeResolvedTheme = resolved;
    if (root) root.dataset.theme = resolved;
    syncThemeColor(root);
    emitAppearance();
  };
  if (mode === "light" || mode === "dark") {
    setResolved(mode);
    return;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setResolved(query.matches ? "dark" : "light");
    systemMediaQuery = query;
    systemMediaListener = sync;
    query.addEventListener("change", sync);
    sync();
  } else {
    setResolved("light");
  }
}

/** Applies a pack palette (`data-palette`) without remounting any React tree or editor. */
export function applyPalette(
  palette: string | null | undefined,
  options?: { locked?: boolean; root?: HTMLElement },
): void {
  const root = options?.root ?? (typeof document !== "undefined" ? document.documentElement : undefined);
  const desc = packDescriptor(installed?.id);
  const available = installed?.palettes ?? desc?.palettes ?? [];
  const defaultId = installed?.defaultPalette ?? desc?.defaultPalette ?? available[0]?.id ?? "default";
  const resolved = palette && (!available.length || available.some((entry) => entry.id === palette)) ? palette : defaultId;
  activePalette = resolved;
  if (options?.locked !== undefined) activePaletteLocked = options.locked;
  if (root) {
    if (resolved === "default") root.removeAttribute("data-palette");
    else root.dataset.palette = resolved;
  }
  syncThemeColor(root);
  emitAppearance();
}

/** Applies personal per-pack layout preferences (e.g. pinned/hidden rail apps) reactively without remounting. */
export function applyLayout(layout: InterfacePackLayout | undefined): void {
  activeLayout = layout;
  emitAppearance();
}

/** Follow the device theme unless the embedding page has already chosen a theme. */
export function followSystemTheme(root = document.documentElement) {
  if (root.hasAttribute("data-theme")) {
    activeResolvedTheme = root.dataset.theme === "dark" ? "dark" : "light";
    syncThemeColor(root);
    emitAppearance();
    return;
  }
  applyThemeMode("system", root);
}

/** The pack installed on this page, if any. */
export const currentPack = (): InterfacePack | undefined => installed;

// The shell and its pages must agree when a sidebar header gives way to the app's own compact navigation.
export const CompactNavigation = createContext(false);

export function useSidebarHeaderAction(): boolean {
  const compact = useContext(CompactNavigation);
  return !compact && currentPack()?.capabilities?.sidebarActionStyle === "header";
}

/** Optional icon override provided by the installed interface pack for a semantic symbol name. */
export const packIcon = (name: string): IconComponent | undefined => installed?.icons?.resolve?.(name);

/** Resets runtime registry state (tests only). */
export function resetInterfaceForTests(): void {
  installed = undefined;
  descriptors = [];
  presentationOptions.clear();
  activeThemeMode = "system";
  activeResolvedTheme = "light";
  activePalette = "default";
  activePaletteLocked = false;
  activeLayout = undefined;
  if (systemMediaQuery && systemMediaListener) {
    systemMediaQuery.removeEventListener("change", systemMediaListener);
    systemMediaQuery = undefined;
    systemMediaListener = undefined;
  }
  notifyPackChange();
  emitAppearance();
}
