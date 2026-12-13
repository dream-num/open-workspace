import assert from "node:assert/strict";
import { test } from "node:test";
import { NAVIGATION_SEPARATOR, navigationGroups, placeNavigation, type NavigationEntry } from "@open-workspace/client-core/navigation";
import { navigation } from "./navigation.ts";

test("Slack rail prioritizes communication & files hubs and caps primary rail entries cleanly", () => {
  const entries: NavigationEntry[] = [
    { id: "app:drive", type: "app", home: true, group: "files" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:chat", type: "app", group: "communication" },
    { id: "app:mail", type: "app", group: "communication" },
    { id: "app:calendar", type: "app", group: "communication" },
    { id: "app:meet", type: "app", group: "communication" },
    { id: "app:notifications", type: "app", group: "more" },
    { id: "app:contacts", type: "app", group: "communication" },
    { id: "app:admin", type: "app", group: "workspace" },
    { id: "link:0", type: "link" },
  ];
  const placed = placeNavigation(navigation("rail", entries), entries);
  assert.deepEqual(placed.problems, []);
  assert.deepEqual(
    placed.entries.map((entry) => entry === NAVIGATION_SEPARATOR ? NAVIGATION_SEPARATOR : entry.id),
    ["app:chat", "app:drive", "app:mail", "app:calendar", "app:meet", "app:notifications"],
  );
});

test("Slack More overflow launcher omits rail-pinned hubs and document apps, keeping overflow workspace tools and org links", () => {
  const entries: NavigationEntry[] = [
    { id: "app:chat", type: "app", group: "communication" },
    { id: "app:drive", type: "app", home: true, group: "files" },
    { id: "app:mail", type: "app", group: "communication" },
    { id: "app:calendar", type: "app", group: "communication" },
    { id: "app:meet", type: "app", group: "communication" },
    { id: "app:contacts", type: "app", group: "communication" },
    { id: "app:doc", type: "app", makesFiles: true, group: "files" },
    { id: "app:sheet", type: "app", makesFiles: true, group: "files" },
    { id: "app:groups", type: "app", group: "communication" },
    { id: "app:flows", type: "app", makesFiles: true, group: "workspace" },
    { id: "app:admin", type: "app", group: "workspace" },
    { id: "link:0", type: "link" },
  ];
  const groups = navigationGroups(placeNavigation(navigation("launcher", entries), entries).entries)
    .map((group) => group.map((entry) => entry.id));
  assert.deepEqual(groups, [["app:groups"], ["app:flows", "app:admin"], ["link:0"]]);
});
