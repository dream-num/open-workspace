import { currentPack } from "./interface.ts";

/*
 * The navigation apart from its arrangement (U2, docs/design/interface.md, sections 2, 5 and 6).
 *
 * A place that navigates offers its entries: the apps launcher in every header offers the apps this person is offered
 * and the links their organization added; the drawer of an app's home page offers the apps that make files, the page's
 * own actions and the home app. Which entries a place offers is the platform's: it follows who may see what. Where the
 * place stands on the page is the frame's (the bar's `launcher`, the home page's `navigation`), and in which order and
 * groups the entries stand in it is the interface pack's (`arrange.navigation`). An entry the pack leaves out is not
 * drawn there, which forbids nothing: its address still opens it.
 */

/**
 * A place that navigates:
 * - `"launcher"`: the apps launcher in every header
 * - `"drawer"`: the navigation drawer of an app's home page
 * - `"files"`: the file manager's side navigation
 * - `"create"`: the file manager's New menu
 * - `"rail"`: the workspace's persistent left rail, for packs that draw one
 */
export type NavigationPlace = "launcher" | "drawer" | "files" | "create" | "rail";

/** One entry a place offers. */
export interface NavigationEntry {
  /**
   * Unique in its place: `app:<app id>`, `link:<id>` for an organization or extension link, `action:<name>` for the
   * page's own actions, `view:<name>` for a place's views, or `kind:<kind id>` for a creatable file kind.
   */
  id: string;
  type: "app" | "link" | "action" | "view" | "kind";
  /** For an app: whether it makes files. */
  makesFiles?: boolean;
  /** For an app: whether it is the home app, which has the addresses no other app claims. */
  home?: boolean;
  /** Optional source or category identifier (for example, an extension id that groups its links together). */
  group?: string;
}

/** Where a place's entries stand: their ids in order, with `"separator"` between one group and the next. */
export type NavigationArrangement = readonly string[];

export const NAVIGATION_SEPARATOR = "separator";

/** The platform's own arrangement: the entries in the order the place offers them, in one group. */
export const ownNavigation = (entries: readonly NavigationEntry[]): NavigationArrangement => entries.map((entry) => entry.id);

export interface PlacedNavigation<E> {
  /** The entries in the arrangement's order, with the separators where it puts them. */
  entries: (E | typeof NAVIGATION_SEPARATOR)[];
  /** What the arrangement names that the place does not offer, or names twice: left out, the first kept. */
  problems: string[];
}

/**
 * Puts a place's entries where an arrangement says. An id the place does not offer is left out and reported, and so is
 * a second mention of one; separators stand exactly where the arrangement puts them, so that a pack decides its groups.
 */
export function placeNavigation<E extends NavigationEntry>(arrangement: NavigationArrangement, entries: readonly E[]): PlacedNavigation<E> {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const placed = new Set<string>();
  const problems: string[] = [];
  const out: (E | typeof NAVIGATION_SEPARATOR)[] = [];
  for (const id of arrangement) {
    if (id === NAVIGATION_SEPARATOR) { out.push(NAVIGATION_SEPARATOR); continue; }
    const entry = byId.get(id);
    if (!entry) problems.push(`no entry "${id}"`);
    else if (placed.has(id)) problems.push(`"${id}" is placed more than once; the first is kept`);
    else { placed.add(id); out.push(entry); }
  }
  return { entries: out, problems };
}

/** What has been reported, so that a place drawn again does not say the same thing twice. */
const reported = new Set<string>();

/**
 * A place's entries as the installed pack arranges them, or in the platform's own order without a pack or an answer.
 * What the pack names that the place does not offer is left out, with a warning in the console.
 */
export function arrangeNavigation<E extends NavigationEntry>(place: NavigationPlace, entries: readonly E[]): (E | typeof NAVIGATION_SEPARATOR)[] {
  const pack = currentPack();
  const own = ownNavigation(entries);
  const chosen = pack?.arrange?.navigation?.(place, entries, own) ?? own;
  const placed = placeNavigation(chosen, entries);
  for (const problem of placed.problems) {
    const key = `${pack?.id}:${place}:${problem}`;
    if (reported.has(key)) continue;
    reported.add(key);
    console.warn(`The interface pack "${pack?.id}" arranges the ${place}: ${problem}.`);
  }
  return placed.entries;
}

/** Splits placed entries into their groups at the separators; a group may be empty. */
export function navigationGroups<E>(placed: readonly (E | typeof NAVIGATION_SEPARATOR)[]): E[][] {
  const groups: E[][] = [[]];
  for (const entry of placed) {
    if (entry === NAVIGATION_SEPARATOR) groups.push([]);
    else groups[groups.length - 1].push(entry);
  }
  return groups;
}
