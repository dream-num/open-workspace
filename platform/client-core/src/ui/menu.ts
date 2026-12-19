import type { ComponentType, ReactNode } from "react";
import type { IconComponent } from "./symbol";
import { translate, translateText, type Locale } from "../i18n";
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
 * - `access`: the file’s permissions disable the action.
 * - `organization`: the workspace server does it, and the person's organization does not offer it; an administrator
 *   turns it on in Admin. An editor reads that from the server once it opens, so its entry follows the setting.
 * - `agent`: the page works for an app, as a browser agent's page does, and the action is the person's own.
 * - `selection`: the action applies only when a matching element (such as a table) is selected.
 */
export type UnavailableReason = "plugin" | "server" | "offline" | "files" | "planned" | "unsupported" | "pages" | "pageless" | "local" | "access" | "organization" | "agent" | "selection";

export interface MenuAction<C> {
  id: string;
  /** Offered in the phone header when the SDK replaces the desktop menus. */
  phone?: boolean;
  /**
   * English source text, translated when rendered under the id `<namespace>.menu.<id>` in the namespace of the
   * app's messages. A label that is a name or a number, as a font or a zoom ratio, is shown as it is.
   */
  label: string;
  /** Shows the label as it is, in every language: a function name, a size, a language's own name. */
  literal?: boolean;
  /**
   * For entries whose wording follows the state, such as "Create a filter" and "Remove filter": the label's own
   * key, which joins the entry's id, and its English source text.
   */
  labelFor?: (context: C) => { key: string; label: string };
  /** Display form such as "Mod+Shift+H". The editor SDK owns the actual editing shortcuts. */
  shortcut?: string;
  icon?: IconComponent | ComponentType<{ size?: number }>;
  /** Absent when the action is unavailable; the entry then renders disabled with `reason`. */
  run?: (context: C) => unknown;
  checked?: (context: C) => boolean;
  reason?: UnavailableReason;
  /** Returns a reason while the current state rules the action out, for example a page feature in a pageless document. */
  blocked?: (context: C) => UnavailableReason | false | undefined;
  /** Layout of a submenu popup: standard vertical list (default) or a 3-column visual preset grid. */
  layout?: "list" | "grid";
  /** Three-level miniature markers (e.g. `["●", "○", "■"]` or `["1.", "a.", "i."]`) drawn in a visual preset grid tile. */
  preview?: readonly [string, string, string];
  children?: MenuEntry<C>[];
  /** Custom interactive panel shown as the submenu popup (for example, a table grid or shape gallery). */
  panel?: (context: C, close: () => void) => ReactNode;
}

export type MenuEntry<C> = MenuAction<C> | "separator";

export interface MenuGroup<C> {
  id: string;
  label: string;
  entries: MenuEntry<C>[];
}

export function isAvailable<C>(entry: MenuAction<C>, context: C): boolean {
  if (entry.blocked?.(context)) return false;
  if (entry.children) return entry.children.some((child) => child !== "separator" && isAvailable(child, context));
  return Boolean(entry.run || entry.panel);
}

/** The message ids of the reasons. */
const reasons: Record<UnavailableReason, string> = {
  plugin: "workspace.unavailable.plugin",
  server: "workspace.unavailable.server",
  offline: "workspace.unavailable.offline",
  files: "workspace.unavailable.files",
  planned: "workspace.unavailable.planned",
  unsupported: "workspace.unavailable.unsupported",
  pages: "workspace.unavailable.pages",
  pageless: "workspace.unavailable.pageless",
  local: "workspace.unavailable.local",
  access: "workspace.askForAccess",
  organization: "workspace.unavailable.organization",
  agent: "workspace.unavailable.agent",
  selection: "workspace.unavailable.selection",
};

/** The label of a menu entry in `locale`, under its id in the namespace of the app's messages. */
export function entryLabel<C>(namespace: string, entry: MenuAction<C>, locale: Locale, context: C): string {
  const variant = entry.labelFor?.(context);
  if (entry.literal) return variant?.label ?? entry.label;
  return variant ? translateText(`${namespace}.menu.${entry.id}.${variant.key}`, variant.label, locale) : translateText(`${namespace}.menu.${entry.id}`, entry.label, locale);
}

/**
 * Every text a set of menus can show, as message ids with their English: the groups, the entries of every submenu,
 * and the wording an entry has in the current state. An editor declares them when it opens, so that a language's
 * missing texts are known before anyone opens the menu that shows them (GLB-021).
 */
export function menuTexts<C>(namespace: string, groups: MenuGroup<C>[], context: C): [string, string][] {
  const found: [string, string][] = [];
  const walk = (entries: MenuEntry<C>[]) => {
    for (const entry of entries) {
      if (entry === "separator") continue;
      const variant = entry.labelFor?.(context);
      if (!entry.literal) found.push(variant ? [`${namespace}.menu.${entry.id}.${variant.key}`, variant.label] : [`${namespace}.menu.${entry.id}`, entry.label]);
      if (entry.children) walk(entry.children);
    }
  };
  for (const group of groups) {
    found.push([`${namespace}.menu.${group.id}`, group.label]);
    walk(group.entries);
  }
  return found;
}

/** The label of a menu group, such as "File", under `<namespace>.menu.<group id>`. */
export const groupLabel = <C>(namespace: string, group: MenuGroup<C>, locale: Locale) => translateText(`${namespace}.menu.${group.id}`, group.label, locale);

export function reasonFor(reason: UnavailableReason, locale: Locale) {
  // What "offline" means depends on where the files are kept, which the storage knows.
  return translate(reason === "local" ? filesPlace().note : reasons[reason], locale);
}

export function reasonText<C>(entry: MenuAction<C>, locale: Locale, context: C) {
  const blocked = entry.blocked?.(context);
  const reason = ((entry.run || entry.panel || entry.children) && blocked) || entry.reason || "unsupported";
  return reasonFor(reason, locale);
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** "Mod+Z" becomes "⌘Z" on macOS and "Ctrl+Z" elsewhere, matching how Google prints shortcuts. */
export function shortcutText(shortcut: string) {
  const keys = shortcut.split("+").map((key) => key === "Mod" ? (isMac ? "⌘" : "Ctrl") : key === "Alt" && isMac ? "Option" : key);
  return isMac && keys.length === 2 && keys[0] === "⌘" ? keys.join("") : keys.join("+");
}
