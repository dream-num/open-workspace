import type { LucideIcon } from "lucide-react";
import { translate, type Locale } from "../i18n";

/**
 * Why an entry that exists in the reference product cannot run here:
 * - `plugin`: Univer has the feature, but its plugin is not installed in this build.
 * - `server`: it depends on the backend stage (sharing, history, Office conversion).
 * - `files`: the action lives in the file list for now.
 * - `planned`: the SDK supports it and this application has not wired it up yet.
 * - `unsupported`: the installed SDK has no public command or Facade method for it.
 */
export type UnavailableReason = "plugin" | "server" | "files" | "planned" | "unsupported";

export interface MenuAction<C> {
  id: string;
  /** English source text; translated when rendered. */
  label: string;
  /** Display form such as "Mod+Shift+H". The editor SDK owns the actual editing shortcuts. */
  shortcut?: string;
  icon?: LucideIcon;
  /** Absent when the action is unavailable; the entry then renders disabled with `reason`. */
  run?: (context: C) => unknown;
  checked?: (context: C) => boolean;
  reason?: UnavailableReason;
  children?: MenuEntry<C>[];
}

export type MenuEntry<C> = MenuAction<C> | "separator";

export interface MenuGroup<C> {
  id: string;
  label: string;
  entries: MenuEntry<C>[];
}

export function isAvailable<C>(entry: MenuAction<C>): boolean {
  if (entry.children) return entry.children.some((child) => child !== "separator" && isAvailable(child));
  return Boolean(entry.run);
}

const reasons: Record<UnavailableReason, string> = {
  plugin: "Needs a Univer plugin that is not installed yet",
  server: "Available once the server is connected",
  files: "Available from the file list",
  planned: "Planned for a later step",
  unsupported: "Not supported by the Univer SDK yet",
};

export function reasonText<C>(entry: MenuAction<C>, locale: Locale) {
  return translate(reasons[entry.reason ?? "unsupported"], locale);
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** "Mod+Z" becomes "⌘Z" on macOS and "Ctrl+Z" elsewhere, matching how Google prints shortcuts. */
export function shortcutText(shortcut: string) {
  const keys = shortcut.split("+").map((key) => key === "Mod" ? (isMac ? "⌘" : "Ctrl") : key === "Alt" && isMac ? "Option" : key);
  return isMac && keys.length === 2 && keys[0] === "⌘" ? keys.join("") : keys.join("+");
}
