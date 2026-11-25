import { NAVIGATION_SEPARATOR, type NavigationArrangement, type NavigationEntry, type NavigationPlace } from "@open-workspace/client-core/navigation";

/**
 * Google's navigation (docs/ui/home.md). The launcher: the apps as the platform orders them, then the organization's
 * own links in a card of their own under them, as a company's apps stand in Google's launcher. The drawer of an
 * editor's home page: the apps that make files, then the page's own actions (the template gallery on a phone, settings,
 * help), then the home app, each group divided from the next, as the drawer of Google Docs, Sheets and Slides has them.
 *
 * Written as rules over what the place offers rather than as a list of ids, so that an app installed later, or an
 * action a page adds, finds its group without the pack naming it.
 */
export function navigation(place: NavigationPlace, entries: readonly NavigationEntry[]): NavigationArrangement {
  const ids = (keep: (entry: NavigationEntry) => boolean) => entries.filter(keep).map((entry) => entry.id);
  if (place === "launcher") return [...ids((entry) => entry.type !== "link"), NAVIGATION_SEPARATOR, ...ids((entry) => entry.type === "link")];
  return [
    ...ids((entry) => entry.type === "app" && !entry.home), NAVIGATION_SEPARATOR,
    ...ids((entry) => entry.type === "action"), NAVIGATION_SEPARATOR,
    ...ids((entry) => entry.type === "app" && Boolean(entry.home)),
  ];
}
