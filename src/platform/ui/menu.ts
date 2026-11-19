import type { LucideIcon } from "lucide-react";
import { translate, type Locale } from "../i18n";
import { filesPlace } from "../storage";

/**
 * Why an entry that exists in the reference product cannot run here:
 * - `plugin`: Univer has the feature, but its plugin is not installed in this build.
 * - `server`: it depends on a backend stage that is not built yet (sharing, version history).
 * - `offline`: the workspace server does it and is not running, as for Office import and export.
 * - `files`: the action lives in the file list for now.
 * - `planned`: the SDK supports it and this application has not wired it up yet.
 * - `unsupported`: the installed SDK has no public command or Facade method for it.
 * - `pages`, `pageless`: the SDK offers it only in the other document format.
 * - `local`: there is nothing to do, because a local workspace already behaves that way.
 */
export type UnavailableReason = "plugin" | "server" | "offline" | "files" | "planned" | "unsupported" | "pages" | "pageless" | "local";

export interface MenuAction<C> {
  id: string;
  /** English source text; translated when rendered. */
  label: string;
  /** For entries whose wording follows the state, such as "Create a filter" and "Remove filter". Returns English source text. */
  labelFor?: (context: C) => string;
  /** Display form such as "Mod+Shift+H". The editor SDK owns the actual editing shortcuts. */
  shortcut?: string;
  icon?: LucideIcon;
  /** Absent when the action is unavailable; the entry then renders disabled with `reason`. */
  run?: (context: C) => unknown;
  checked?: (context: C) => boolean;
  reason?: UnavailableReason;
  /** Returns a reason while the current state rules the action out, for example a page feature in a pageless document. */
  blocked?: (context: C) => UnavailableReason | false | undefined;
  children?: MenuEntry<C>[];
}

export type MenuEntry<C> = MenuAction<C> | "separator";

export interface MenuGroup<C> {
  id: string;
  label: string;
  entries: MenuEntry<C>[];
}

export function isAvailable<C>(entry: MenuAction<C>, context: C): boolean {
  if (entry.children) return entry.children.some((child) => child !== "separator" && isAvailable(child, context));
  return Boolean(entry.run) && !entry.blocked?.(context);
}

const reasons: Record<UnavailableReason, string> = {
  plugin: "Needs a Univer plugin that is not installed yet",
  server: "Available once the server is connected",
  offline: "Start the workspace server (pnpm serve) to use this",
  files: "Available from the file list",
  planned: "Planned for a later step",
  unsupported: "Not supported by the Univer SDK yet",
  pages: "Available when the document has pages",
  pageless: "Available in pageless format",
  local: "Files in this workspace are stored on this device and open without a connection.",
};

export function reasonText<C>(entry: MenuAction<C>, locale: Locale, context: C) {
  const reason = (entry.run && entry.blocked?.(context)) || entry.reason || "unsupported";
  // What "offline" means depends on where the files are kept, which the storage knows.
  return translate(reason === "local" ? filesPlace().note : reasons[reason], locale);
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** "Mod+Z" becomes "⌘Z" on macOS and "Ctrl+Z" elsewhere, matching how Google prints shortcuts. */
export function shortcutText(shortcut: string) {
  const keys = shortcut.split("+").map((key) => key === "Mod" ? (isMac ? "⌘" : "Ctrl") : key === "Alt" && isMac ? "Option" : key);
  return isMac && keys.length === 2 && keys[0] === "⌘" ? keys.join("") : keys.join("+");
}
