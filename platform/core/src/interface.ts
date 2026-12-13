/*
 * Shared interface pack & appearance contracts between page and server (U8, decision 0107).
 * Pure data and types only — no DOM, no React, no client imports — so both the browser and the
 * server (and future GPUI / iOS SwiftUI / Android Compose clients) read the same shape.
 */

export type InterfaceThemeMode = "system" | "light" | "dark";

export const interfaceThemeModes: readonly InterfaceThemeMode[] = ["system", "light", "dark"];
export const INTERFACE_CHANGED_EVENT = "admin.interface.changed";
export const CHAT_MESSAGE_PRESENTATION = "chat.message";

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

/** The effective interface pack and appearance resolved for a signed-in person in an organization. */
export interface EffectiveInterface {
  readonly pack: string;
  readonly theme: InterfaceThemeMode;
  readonly palette: string;
  readonly paletteLocked?: boolean;
}
