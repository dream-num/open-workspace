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

const RAIL_PRIMARY = [
  "app:chat",
  "app:drive",
  "app:mail",
  "app:calendar",
  "app:meet",
  "app:notifications",
  "app:contacts",
  "app:admin",
] as const;
const RAIL_PRIMARY_LIMIT = 6;
const DRIVE_VIEWS = new Set([
  "view:home", "view:projects", "view:files", "view:shared", "view:recent", "view:starred", "view:trash", "view:storage",
]);
const DRIVE_NEW_ACTIONS = new Set(["action:folder", "action:upload", "action:upload-folder", "action:project"]);
const LAUNCHER_GROUP_ORDER = ["communication", "workspace", "more"];

/** Picks up to 6 primary workspace hubs pinned on the persistent 70px left rail. */
function pickRailIds(entries: readonly NavigationEntry[]): string[] {
  const appsOnly = entries.filter((entry) => entry.type === "app");
  const preferred = pick(appsOnly, RAIL_PRIMARY);
  const chosen = new Set(preferred);
  const fill = appsOnly
    .filter((entry) => !chosen.has(entry.id) && (entry.home || !entry.makesFiles))
    .map((entry) => entry.id);
  const rest = appsOnly
    .filter((entry) => !chosen.has(entry.id) && !fill.includes(entry.id))
    .map((entry) => entry.id);
  return [...preferred, ...fill, ...rest].slice(0, RAIL_PRIMARY_LIMIT);
}

/**
 * Slack pack navigation arrangement (docs/ui/slack/shell.md & docs/ui/slack/apps.md):
 * - `"rail"`: puts primary workspace hubs first (Chat, Drive, Mail, Calendar, Meet, Contacts/Notifications, Admin)
 *   capped at 6 pinned rail icons so the 70px rail stays scannable.
 * - `"launcher"` (Slack's `More` overflow menu): intentionally omits both the hubs already pinned on the 70px rail
 *   and standalone document-creation apps (`makesFiles`, which live inside Drive/Files & `+ New` in Slack's IA),
 *   showing only overflow workspace tools and organization links in a compact list.
 * - `"drawer"`: groups file-making apps, page actions, and the home app cleanly.
 * - `"files"` and `"create"`: keep Drive's logical groupings intact with Slack's visual skin.
 */
export function navigation(place: NavigationPlace, entries: readonly NavigationEntry[]): NavigationArrangement {
  const ids = (keep: (entry: NavigationEntry) => boolean) => entries.filter(keep).map((entry) => entry.id);

  if (place === "rail") {
    return pickRailIds(entries);
  }

  if (place === "launcher") {
    const pinnedOnRail = new Set(pickRailIds(entries));
    // Slack's More menu shows only overflow non-document apps plus organization links:
    // omit hubs already pinned on the 70px rail and document-suite apps (`group === "files"`, which live in Drive),
    // while keeping workspace tools like Flows, Sites, Approvals, Decisions, Ask Nova, Admin, and Groups.
    const appEntries = entries.filter(
      (entry) => entry.type !== "link" && !pinnedOnRail.has(entry.id) && entry.group !== "files" && !(entry.makesFiles && !entry.group),
    );
    const linkIds = ids((entry) => entry.type === "link");
    if (!appEntries.some((entry) => Boolean(entry.group))) {
      return separated([appEntries.map((entry) => entry.id), linkIds]);
    }
    const ordered: string[][] = [];
    for (const key of LAUNCHER_GROUP_ORDER) {
      const groupIds = appEntries.filter((entry) => entry.group === key).map((entry) => entry.id);
      if (groupIds.length) ordered.push(groupIds);
    }
    const extra = appEntries.filter((entry) => !entry.group || !LAUNCHER_GROUP_ORDER.includes(entry.group)).map((entry) => entry.id);
    if (extra.length) ordered.push(extra);
    if (linkIds.length) ordered.push(linkIds);
    return separated(ordered);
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
      ids((entry) => entry.type !== "link" && !DRIVE_VIEWS.has(entry.id)),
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
