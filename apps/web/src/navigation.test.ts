import assert from "node:assert/strict";
import { test } from "node:test";
import { navigation } from "@open-workspace/interface-google/arrange/navigation";
import { NAVIGATION_SEPARATOR, placeNavigation, type NavigationEntry } from "@open-workspace/client-core/navigation";

/*
 * The navigation of the pack this page installs (U2): Google's launcher and the drawer of the editors' home pages,
 * arranged as docs/ui/home.md records them, by rules that hold for apps and actions the pack does not name.
 */

const ids = (place: "launcher" | "drawer", entries: NavigationEntry[]) => {
  const placed = placeNavigation(navigation(place, entries), entries);
  assert.deepEqual(placed.problems, [], "Google's arrangement names only what is offered");
  return placed.entries.map((entry) => entry === NAVIGATION_SEPARATOR ? entry : entry.id);
};

test("Google's launcher: the apps in the platform's order, then the organization's links in a group of their own", () => {
  const entries: NavigationEntry[] = [
    { id: "app:drive", type: "app", home: true }, { id: "app:doc", type: "app", makesFiles: true }, { id: "link:0", type: "link" },
    { id: "app:mail", type: "app" }, { id: "link:1", type: "link" },
  ];
  assert.deepEqual(ids("launcher", entries), ["app:drive", "app:doc", "app:mail", "separator", "link:0", "link:1"]);
  assert.deepEqual(ids("launcher", entries.filter((entry) => entry.type === "app")), ["app:drive", "app:doc", "app:mail", "separator"],
    "without links the second group is empty, and the launcher draws no card for it");
});

test("Google's drawer: the apps that make files, the page's actions, then the home app, each group divided", () => {
  const entries: NavigationEntry[] = [
    { id: "app:doc", type: "app", makesFiles: true }, { id: "app:sheet", type: "app", makesFiles: true },
    { id: "action:templates", type: "action" }, { id: "action:settings", type: "action" }, { id: "action:help", type: "action" },
    { id: "app:drive", type: "app", home: true, makesFiles: true },
  ];
  assert.deepEqual(ids("drawer", entries), ["app:doc", "app:sheet", "separator", "action:templates", "action:settings", "action:help", "separator", "app:drive"]);
});
