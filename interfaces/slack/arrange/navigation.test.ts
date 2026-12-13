import assert from "node:assert/strict";
import { test } from "node:test";
import { NAVIGATION_SEPARATOR, navigationGroups, placeNavigation, type NavigationEntry } from "@open-workspace/client-core/navigation";
import { navigation } from "./navigation.ts";

test("Slack rail puts Workspace Agent first followed by Chat Home, Files, Mail, Calendar, Meet, Flows, Forms, Sites, Contacts (omitting Admin & Office docs)", () => {
  const entries: NavigationEntry[] = [
    { id: "app:drive", type: "app", home: true, group: "files" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:chat", type: "app", group: "communication" },
    { id: "app:copilot", type: "app", group: "workspace" },
    { id: "app:mail", type: "app", group: "communication" },
    { id: "app:calendar", type: "app", group: "communication" },
    { id: "app:meet", type: "app", group: "communication" },
    { id: "app:flows", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:forms", type: "app", makesFiles: true, group: "files" },
    { id: "app:sites", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:contacts", type: "app", group: "communication" },
    { id: "app:groups", type: "app", group: "communication" },
    { id: "app:admin", type: "app", group: "workspace" },
    { id: "link:0", type: "link" },
  ];
  const placed = placeNavigation(navigation("rail", entries), entries);
  assert.deepEqual(placed.problems, []);
  assert.deepEqual(
    placed.entries.map((entry) => entry === NAVIGATION_SEPARATOR ? NAVIGATION_SEPARATOR : entry.id),
    [
      "app:copilot", "app:chat", "app:drive", "app:mail", "app:calendar",
      "app:meet", "app:flows", "app:forms", "app:sites", "app:contacts",
    ],
  );
});

test("Slack More overflow launcher omits rail-pinned hubs, top-bar Admin, and Office docs, keeping overflow tools and org links", () => {
  const entries: NavigationEntry[] = [
    { id: "app:copilot", type: "app", group: "workspace" },
    { id: "app:chat", type: "app", group: "communication" },
    { id: "app:drive", type: "app", home: true, group: "files" },
    { id: "app:mail", type: "app", group: "communication" },
    { id: "app:calendar", type: "app", group: "communication" },
    { id: "app:meet", type: "app", group: "communication" },
    { id: "app:flows", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:forms", type: "app", makesFiles: true, group: "files" },
    { id: "app:sites", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:contacts", type: "app", group: "communication" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:sheet", type: "app", makesFiles: true, group: "files" },
    { id: "app:groups", type: "app", group: "communication" },
    { id: "app:approvals", type: "app", group: "workspace" },
    { id: "app:decisions", type: "app", group: "workspace" },
    { id: "app:admin", type: "app", group: "workspace" },
    { id: "link:0", type: "link" },
  ];
  const groups = navigationGroups(placeNavigation(navigation("launcher", entries), entries).entries)
    .map((group) => group.map((entry) => entry.id));
  assert.deepEqual(groups, [["app:groups"], ["app:approvals", "app:decisions"], ["link:0"]]);
});

test("Slack Files sidebar places Office product homes right below primary file views", () => {
  const entries: NavigationEntry[] = [
    { id: "view:home", type: "view" },
    { id: "view:projects", type: "view" },
    { id: "view:files", type: "view" },
    { id: "view:shared", type: "view" },
    { id: "view:recent", type: "view" },
    { id: "view:starred", type: "view" },
    { id: "view:trash", type: "view" },
    { id: "view:storage", type: "view" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:sheet", type: "app", makesFiles: true, group: "files" },
    { id: "app:slide", type: "app", makesFiles: true, group: "files" },
  ];
  const groups = navigationGroups(placeNavigation(navigation("files", entries), entries).entries)
    .map((group) => group.map((entry) => entry.id));
  assert.deepEqual(groups, [
    ["view:home", "view:projects", "view:files"],
    ["app:doc", "app:sheet", "app:slide"],
    ["view:shared", "view:recent", "view:starred"],
    ["view:trash", "view:storage"],
  ]);
});
