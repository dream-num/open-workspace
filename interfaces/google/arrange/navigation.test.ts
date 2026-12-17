import assert from "node:assert/strict";
import { test } from "node:test";
import { navigation } from "./navigation.ts";
import { NAVIGATION_SEPARATOR, placeNavigation, type NavigationEntry, type NavigationPlace } from "@open-workspace/client-core/navigation";

/*
 * The navigation of the pack this page installs (U2): Google's launcher, the drawer of the editors' home pages,
 * and Drive's sidebar and New menu, arranged as docs/ui/home.md and docs/ui/drive.md record them, by rules that
 * hold for apps, views, file kinds and actions the pack does not name.
 */

const ids = (place: NavigationPlace, entries: NavigationEntry[]) => {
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
  assert.deepEqual(ids("launcher", entries.filter((entry) => entry.type === "app")), ["app:drive", "app:doc", "app:mail"]);

  const grouped: NavigationEntry[] = [
    { id: "app:drive", type: "app", home: true, group: "files" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:mail", type: "app", group: "communication" },
    { id: "app:tasks", type: "app", group: "communication" },
    { id: "app:workbench", type: "app", group: "footer" },
    { id: "app:flows", type: "app", group: "workspace" },
    { id: "app:forms", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:admin", type: "app", group: "footer" },
    { id: "link:0", type: "link" },
  ];
  assert.deepEqual(ids("launcher", grouped), [
    "app:mail", "app:tasks", "separator",
    "app:drive", "app:doc", "separator",
    "app:flows", "app:forms", "separator",
    "link:0", "separator",
    "app:workbench", "app:admin",
  ]);
  for (const id of ["app:workbench", "app:admin"]) {
    const offered = grouped.filter(entry => entry.group !== "footer" || entry.id === id);
    assert.deepEqual(ids("launcher", offered).slice(-3), ["link:0", "separator", id]);
  }
  assert.deepEqual(ids("launcher", grouped.filter(entry => entry.group !== "footer")).slice(-2), ["separator", "link:0"]);
});

test("Google's communication rail keeps only offered apps in Mail, Chat, Meet order", () => {
  const entries: NavigationEntry[] = [
    { id: "app:meet", type: "app" }, { id: "app:drive", type: "app" },
    { id: "app:mail", type: "app" }, { id: "app:chat", type: "app" },
  ];
  assert.deepEqual(ids("rail", entries), ["app:mail", "app:chat", "app:meet"]);
  assert.deepEqual(ids("rail", entries.slice(0, 3)), ["app:mail", "app:meet"]);
});

test("Google's drawer: the apps that make files, the page's actions, then the home app, each group divided", () => {
  const entries: NavigationEntry[] = [
    { id: "app:doc", type: "app", makesFiles: true }, { id: "app:sheet", type: "app", makesFiles: true },
    { id: "action:templates", type: "action" }, { id: "action:settings", type: "action" }, { id: "action:help", type: "action" },
    { id: "app:drive", type: "app", home: true, makesFiles: true },
  ];
  assert.deepEqual(ids("drawer", entries), ["app:doc", "app:sheet", "separator", "action:templates", "action:settings", "action:help", "separator", "app:drive"]);
});

test("Google's Drive sidebar: the four view groups, then any extra view, then each extension's links in its own group", () => {
  const views: NavigationEntry[] = [
    { id: "view:home", type: "view" }, { id: "view:projects", type: "view" }, { id: "view:files", type: "view" },
    { id: "view:shared", type: "view" }, { id: "view:recent", type: "view" }, { id: "view:starred", type: "view" },
    { id: "view:trash", type: "view" }, { id: "view:storage", type: "view" },
  ];
  assert.deepEqual(ids("files", views), [
    "view:home", "view:projects", "separator",
    "view:files", "separator",
    "view:shared", "view:recent", "view:starred", "separator",
    "view:trash", "view:storage",
  ]);
  const withExtensions: NavigationEntry[] = [
    ...views,
    { id: "view:extra", type: "view" },
    { id: "link:ext-a:0", type: "link", group: "ext-a" },
    { id: "link:ext-a:1", type: "link", group: "ext-a" },
    { id: "link:ext-b:0", type: "link", group: "ext-b" },
  ];
  assert.deepEqual(ids("files", withExtensions), [
    "view:home", "view:projects", "separator",
    "view:files", "separator",
    "view:shared", "view:recent", "view:starred", "separator",
    "view:trash", "view:storage", "separator",
    "view:extra", "separator",
    "link:ext-a:0", "link:ext-a:1", "separator",
    "link:ext-b:0",
  ]);
});

test("Google's Drive New menu: folder, uploads, optional shared drive, extra actions, then creatable kinds", () => {
  const base: NavigationEntry[] = [
    { id: "action:folder", type: "action" },
    { id: "action:upload", type: "action" },
    { id: "action:upload-folder", type: "action" },
    { id: "kind:doc", type: "kind" },
    { id: "kind:sheet", type: "kind" },
  ];
  assert.deepEqual(ids("create", base), [
    "action:folder", "separator",
    "action:upload", "action:upload-folder", "separator",
    "kind:doc", "kind:sheet",
  ], "omitting shared drive leaves no double separator");
  const withDrive: NavigationEntry[] = [
    ...base.slice(0, 3),
    { id: "action:project", type: "action" },
    { id: "action:scan", type: "action" },
    ...base.slice(3),
  ];
  assert.deepEqual(ids("create", withDrive), [
    "action:folder", "separator",
    "action:upload", "action:upload-folder", "separator",
    "action:project", "separator",
    "action:scan", "separator",
    "kind:doc", "kind:sheet",
  ]);
});
