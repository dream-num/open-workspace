import { NAVIGATION_SEPARATOR, type NavigationArrangement, type NavigationEntry, type NavigationPlace } from "@open-workspace/client-core/navigation";

/** Joins non-empty groups of ids with a separator between each pair. */
const separated = (groups: readonly (readonly string[])[]): NavigationArrangement =>
  groups.filter((group) => group.length > 0).flatMap((group, index) => (index === 0 ? group : [NAVIGATION_SEPARATOR, ...group]));

/** Picks ids from `entries` matching `wanted` in `wanted`'s order. */
const pick = (entries: readonly NavigationEntry[], wanted: readonly string[]): string[] => {
  const offered = new Set(entries.map((entry) => entry.id));
  return wanted.filter((id) => offered.has(id));
};

/** Groups entries by their `group` key in the order those groups first appear. */
function byGroup(entries: readonly NavigationEntry[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const entry of entries) {
    const key = entry.group ?? "";
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(entry.id);
  }
  return [...groups.values()];
}

const DRIVE_VIEWS = new Set([
  "view:home", "view:projects", "view:files", "view:shared", "view:recent", "view:starred", "view:trash", "view:storage",
]);
const DRIVE_NEW_ACTIONS = new Set(["action:folder", "action:upload", "action:upload-folder", "action:project"]);

/**
 * Google's navigation (docs/ui/home.md, docs/ui/drive.md).
 * - The launcher: the apps as the platform orders them, then the organization's own links in a card of their own under
 *   them, as a company's apps stand in Google's launcher.
 * - The drawer of an editor's home page: the apps that make files, then the page's own actions (the template gallery on
 *   a phone, settings, help), then the home app, each group divided from the next.
 * - Drive's side navigation ("files"): Home and Shared drives, then My files, then Shared with me / Recent / Starred,
 *   then Trash and Storage, followed by any further views and each extension's links in its own group.
 * - Drive's New menu ("create"): New folder, uploads, New shared drive (when offered), any further actions, then the
 *   creatable file kinds, each non-empty group divided from the next.
 *
 * Written so that an app, file kind, view or action added later finds its group without the pack naming it.
 */
const LAUNCHER_GROUP_ORDER = ["communication", "files", "workspace", "more", "admin"];

export function navigation(place: NavigationPlace, entries: readonly NavigationEntry[]): NavigationArrangement {
  const ids = (keep: (entry: NavigationEntry) => boolean) => entries.filter(keep).map((entry) => entry.id);
  if (place === "rail") return pick(entries, ["app:mail", "app:chat", "app:meet"]);
  if (place === "launcher") {
    const appEntries = entries.filter((entry) => entry.type !== "link");
    const linkIds = ids((entry) => entry.type === "link");
    if (!appEntries.some((entry) => Boolean(entry.group))) {
      return [...appEntries.map((entry) => entry.id), NAVIGATION_SEPARATOR, ...linkIds];
    }
    const ordered: string[][] = [];
    for (const key of LAUNCHER_GROUP_ORDER) {
      const groupIds = appEntries.filter((entry) => entry.group === key).map((entry) => entry.id);
      if (groupIds.length) ordered.push(groupIds);
    }
    const extra = appEntries.filter((entry) => !entry.group || !LAUNCHER_GROUP_ORDER.includes(entry.group)).map((entry) => entry.id);
    if (extra.length) ordered.push(extra);
    return [...separated(ordered), NAVIGATION_SEPARATOR, ...linkIds];
  }
  if (place === "drawer") {
    return [
      ...ids((entry) => entry.type === "app" && !entry.home), NAVIGATION_SEPARATOR,
      ...ids((entry) => entry.type === "action"), NAVIGATION_SEPARATOR,
      ...ids((entry) => entry.type === "app" && Boolean(entry.home)),
    ];
  }
  if (place === "files") {
    return separated([
      pick(entries, ["view:home", "view:projects"]),
      pick(entries, ["view:files"]),
      pick(entries, ["view:shared", "view:recent", "view:starred"]),
      pick(entries, ["view:trash", "view:storage"]),
      ids((entry) => entry.type !== "link" && entry.type !== "app" && !DRIVE_VIEWS.has(entry.id)),
      ...byGroup(entries.filter((entry) => entry.type === "link")),
    ]);
  }
  return separated([
    pick(entries, ["action:folder"]),
    pick(entries, ["action:upload", "action:upload-folder"]),
    pick(entries, ["action:project"]),
    ids((entry) => entry.type === "action" && !DRIVE_NEW_ACTIONS.has(entry.id)),
    ids((entry) => entry.type === "kind"),
  ]);
}
