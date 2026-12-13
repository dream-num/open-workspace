import type { ComponentType } from "react";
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
}

/** One built-in color palette offered by an interface pack (`:root[data-palette="<id>"]`). */
export interface InterfacePalette {
  id: string;
  /** Display name or fallback label. */
  name: string;
  /** Optional preview swatches (`[chrome, sidebar, accent]`) for appearance pickers. */
  swatches?: readonly [string, string, string];
}

export interface InterfacePack {
  /** A short name, such as "google". */
  id: string;
  /** What the pack is called where packs are offered. A name, not a message: a pack brings no texts of its own. */
  name: string;
  version: string;
  /** The `INTERFACE_CONTRACT` it was built for. */
  contract: number;
  /** The product it follows, where its measures are recorded, as `docs/ui/` for the pack `google`. */
  reference: string;
  /**
   * The token set's custom properties and contexts, which the application loads as a stylesheet before the first
   * page (`tokens.css`), so that nothing waits for a script to have a color. Listed here so that a page can say
   * which contexts the pack has (`theme`, `shape`, `font`).
   */
  tokens: { stylesheet: string; contexts: Record<string, readonly string[]> };
  /**
   * The stylesheets over the components' class names (`skinClasses` in skin.ts). `stylesheets` are loaded by the
   * application, in order, after the client core's `base.css`. `parts` load lazily alongside the chunk of the
   * component that uses them, so the first page carries only what it needs.
   */
  skin?: {
    stylesheets: readonly string[];
    parts?: Partial<Record<SkinPart, () => Promise<unknown>>>;
  };
  /**
   * The frames, each given the places of frames/places.ts. Absent: the platform's own (frames/own.tsx), which draw the
   * places in order and lay out nothing. A frame keeps the class names and attributes the platform's own put on the
   * outermost element (`ph-bar`, `editor-shell`, `ph-file-home`, `data-print-restricted`), which the apps' stylesheets
   * and the print restriction read.
   */
  /**
   * The pack's icon set declaration and optional per-symbol overrides. The platform ships Material Symbols Outlined
   * (weight 400, optical sizes 20/24/48) as the default used by `google`; another pack (such as Microsoft 365) can
   * resolve overrides by symbol name without modifying any module.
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
  /** Optional built-in color palettes selectable via `data-palette` (e.g. `blue`, `slate`, `emerald`, `plum`). */
  palettes?: readonly InterfacePalette[];
  /** Default palette id when none is chosen by the organization or user. */
  defaultPalette?: string;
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
    /**
     * Where an editor's commands sit for a kind of file. Given the catalog of its commands and the editor's own
     * arrangement; `undefined` keeps the editor's own. Checked against the catalog when the editor opens.
     */
    editor?(kind: string, commands: CommandCatalog<unknown>, own: EditorArrangement): EditorArrangement | undefined;
    /**
     * Where a place's navigation entries stand, and in which groups (navigation.ts). Given the entries the platform
     * offers there, which already follow who may see what, and the platform's own order; `undefined` keeps that order.
     * An entry left out is not drawn in that place, which forbids nothing.
     */
    navigation?(place: NavigationPlace, entries: readonly NavigationEntry[], own: NavigationArrangement): NavigationArrangement | undefined;
  };
}

let installed: InterfacePack | undefined;
const requestedParts = new Set<SkinPart>();
const loadedParts = new WeakMap<InterfacePack, Map<SkinPart, Promise<void>>>();

/** Why a pack cannot be installed, or `undefined` when it can. */
export function refusal(pack: InterfacePack): string | undefined {
  if (!pack.id) return "An interface pack needs an id.";
  if (pack.contract !== INTERFACE_CONTRACT) {
    return `The interface pack "${pack.id}" was built for contract ${pack.contract}; this workspace offers contract ${INTERFACE_CONTRACT}.`;
  }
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
 * Installs the page's interface pack, before the first page draws. A pack built for another contract is refused with
 * the reason, and the page keeps the platform's own frames and arrangements; the call says whether it was installed.
 */
export function installPack(pack: InterfacePack): boolean {
  const reason = refusal(pack);
  if (reason) {
    console.error(reason);
    return false;
  }
  installed = pack;
  for (const part of requestedParts) void loadSkinPart(part);
  return true;
}

/** Follow the device theme unless the embedding page has already chosen a theme. */
export function followSystemTheme(root = document.documentElement) {
  if (root.hasAttribute("data-theme")) return;
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => { root.dataset.theme = dark.matches ? "dark" : "light"; };
  apply();
  dark.addEventListener("change", apply);
}

/** The pack installed on this page, if any. */
export const currentPack = (): InterfacePack | undefined => installed;

/** Optional icon override provided by the installed interface pack for a semantic symbol name. */
export const packIcon = (name: string): IconComponent | undefined => installed?.icons?.resolve?.(name);
