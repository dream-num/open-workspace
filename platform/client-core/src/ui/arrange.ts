import type { MenuAction, MenuEntry, MenuGroup } from "./menu";
import type { ToolEntry } from "./Toolbar";

/*
 * Commands apart from their arrangement (U2, docs/design/interface.md, section 5).
 *
 * An editor declares what it can do as menu and toolbar entries, in the order Google's editor has them: that order is
 * its own arrangement. The platform reads the entries into a catalog keyed by id, and the arrangement into data that
 * names those ids. An interface pack may hand back another arrangement of the same catalog (a ribbon, a shorter
 * toolbar); it is checked against the catalog when the editor opens, and what names a command that is not there is
 * left out with a warning. An arrangement places commands and decides nothing else: whether a command runs, and why
 * not, stays the command's own answer, and a command no arrangement places stays reachable through the search of the
 * menus.
 */

/** One place in a menu: a command by id, a separator, or a submenu whose entries are arranged in turn. */
export type Placement = string | { id: string; entries: Placement[] };

/** A menu of the menu bar. `label` is the English of the menu's name, translated under `<namespace>.menu.<id>`. */
export interface MenuPlacement { id: string; label: string; entries: Placement[] }

/** Where an editor's commands sit: the menus, the toolbar and the prominent actions of the title bar. */
export interface EditorArrangement {
  menus: MenuPlacement[];
  /** Tool ids in order; `"separator"` draws a divider. */
  toolbar: string[];
  actions: string[];
}

type Tool<C> = Exclude<ToolEntry<C>, "separator">;

/** Every command an editor declared, by id. A command is a menu entry or a tool; submenus are commands too. */
export interface CommandCatalog<C> {
  menu: ReadonlyMap<string, MenuAction<C>>;
  tool: ReadonlyMap<string, Tool<C>>;
  /** Ids declared more than once: the first declaration is the one the catalog keeps. */
  duplicates: string[];
}

export const SEPARATOR = "separator";

/** Reads the commands out of an editor's declared menus, toolbar and actions. */
export function commandCatalog<C>(menus: MenuGroup<C>[], toolbar: ToolEntry<C>[], actions: ToolEntry<C>[] = []): CommandCatalog<C> {
  const menu = new Map<string, MenuAction<C>>();
  const tool = new Map<string, Tool<C>>();
  const duplicates = new Set<string>();
  const walk = (entries: MenuEntry<C>[]) => {
    for (const entry of entries) {
      if (entry === "separator") continue;
      if (menu.has(entry.id)) duplicates.add(entry.id);
      else menu.set(entry.id, entry);
      if (entry.children) walk(entry.children);
    }
  };
  for (const group of menus) walk(group.entries);
  for (const entry of [...toolbar, ...actions]) {
    if (entry === "separator") continue;
    if (tool.has(entry.id)) duplicates.add(entry.id);
    else tool.set(entry.id, entry);
  }
  return { menu, tool, duplicates: [...duplicates] };
}

/** The arrangement an editor declared with its commands: Google's, for the editors of the default pack. */
export function arrangementOf<C>(menus: MenuGroup<C>[], toolbar: ToolEntry<C>[], actions: ToolEntry<C>[] = []): EditorArrangement {
  const place = (entries: MenuEntry<C>[]): Placement[] => entries.map((entry) => entry === "separator" ? SEPARATOR
    : entry.children ? { id: entry.id, entries: place(entry.children) } : entry.id);
  const ids = (entries: ToolEntry<C>[]) => entries.map((entry) => entry === "separator" ? SEPARATOR : entry.id);
  return { menus: menus.map((group) => ({ id: group.id, label: group.label, entries: place(group.entries) })), toolbar: ids(toolbar), actions: ids(actions) };
}

/** A divider where something stands on each side of it, and nowhere else. */
function tidy<T>(entries: (T | "separator")[]): (T | "separator")[] {
  const kept: (T | "separator")[] = [];
  for (const entry of entries) {
    if (entry === "separator" && (kept.length === 0 || kept[kept.length - 1] === "separator")) continue;
    kept.push(entry);
  }
  if (kept[kept.length - 1] === "separator") kept.pop();
  return kept;
}

export interface Arranged<C> {
  menus: MenuGroup<C>[];
  toolbar: ToolEntry<C>[];
  actions: ToolEntry<C>[];
  /** What the arrangement names and the catalog does not hold, or holds more than once: left out, or the first taken. */
  problems: string[];
}

/**
 * Puts the catalog's commands where the arrangement says. A place that names no command is left out and reported; a
 * submenu left with nothing in it goes too, and so does a divider with nothing on one side.
 */
export function arrange<C>(arrangement: EditorArrangement, catalog: CommandCatalog<C>): Arranged<C> {
  const problems: string[] = [];
  const ambiguous = new Set(catalog.duplicates);
  const look = <T>(map: ReadonlyMap<string, T>, id: string, where: string): T | undefined => {
    const found = map.get(id);
    if (!found) problems.push(`${where}: no command "${id}"`);
    else if (ambiguous.has(id)) problems.push(`${where}: "${id}" is declared more than once; the first is placed`);
    return found;
  };
  const place = (entries: Placement[], where: string): MenuEntry<C>[] => tidy(entries.flatMap((entry): MenuEntry<C>[] => {
    if (entry === SEPARATOR) return ["separator"];
    const id = typeof entry === "string" ? entry : entry.id;
    const command = look(catalog.menu, id, where);
    if (!command) return [];
    if (typeof entry === "string") return [command];
    const children = place(entry.entries, `${where} › ${id}`);
    if (!children.some((child) => child !== "separator")) {
      problems.push(`${where}: the submenu "${id}" has nothing left in it`);
      return [];
    }
    return [{ ...command, children }];
  }));
  const tools = (ids: string[], where: string): ToolEntry<C>[] =>
    tidy(ids.flatMap((id): ToolEntry<C>[] => id === SEPARATOR ? ["separator"] : [look(catalog.tool, id, where)].filter((tool) => tool !== undefined)));
  return {
    menus: arrangement.menus.map((group) => ({ id: group.id, label: group.label, entries: place(group.entries, group.id) }))
      .filter((group) => group.entries.length > 0),
    toolbar: tools(arrangement.toolbar, "toolbar"),
    actions: tools(arrangement.actions, "actions"),
    problems,
  };
}
