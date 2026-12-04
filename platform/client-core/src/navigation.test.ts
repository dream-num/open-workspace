import assert from "node:assert/strict";
import { test } from "node:test";
import { INTERFACE_CONTRACT, installPack, type InterfacePack } from "./interface.ts";
import { arrangeNavigation, NAVIGATION_SEPARATOR, navigationGroups, ownNavigation, placeNavigation, type NavigationEntry } from "./navigation.ts";

/*
 * The navigation apart from its arrangement (U2): a place offers its entries, the pack says where they stand and in
 * which groups, and what it names that is not offered is left out and said. An entry it leaves out is not drawn.
 */

const entries: NavigationEntry[] = [
  { id: "app:drive", type: "app", home: true },
  { id: "app:doc", type: "app", makesFiles: true },
  { id: "app:sheet", type: "app", makesFiles: true },
  { id: "link:0", type: "link" },
];
const ids = (placed: (NavigationEntry | typeof NAVIGATION_SEPARATOR)[]) => placed.map((entry) => entry === NAVIGATION_SEPARATOR ? entry : entry.id);

test("the platform's own arrangement keeps the order offered, in one group", () => {
  assert.deepEqual(ownNavigation(entries), ["app:drive", "app:doc", "app:sheet", "link:0"]);
  assert.deepEqual(ids(arrangeNavigation("launcher", entries)), ["app:drive", "app:doc", "app:sheet", "link:0"], "without a pack");
});

test("an arrangement places the entries it names, with its separators, and reports what is not offered", () => {
  const placed = placeNavigation(["link:0", NAVIGATION_SEPARATOR, "app:doc", "app:mail", "app:doc", NAVIGATION_SEPARATOR, NAVIGATION_SEPARATOR], entries);
  assert.deepEqual(ids(placed.entries), ["link:0", "separator", "app:doc", "separator", "separator"]);
  assert.deepEqual(placed.problems, ['no entry "app:mail"', '"app:doc" is placed more than once; the first is kept']);
});

test("placed entries split into their groups at the separators, empty groups kept", () => {
  assert.deepEqual(navigationGroups(["a", NAVIGATION_SEPARATOR, NAVIGATION_SEPARATOR, "b", "c"]), [["a"], [], ["b", "c"]]);
  assert.deepEqual(navigationGroups([]), [[]]);
});

test("the installed pack arranges a place, and what it names that is not offered is warned about once", () => {
  const warnings: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  const asked: unknown[] = [];
  const pack: InterfacePack = {
    id: "test", name: "Test", version: "1.0.0", contract: INTERFACE_CONTRACT, reference: "docs/ui/",
    tokens: { stylesheet: "tokens.css", contexts: { theme: ["light"] } },
    arrange: {
      navigation(place, offered, own) {
        asked.push([place, offered.length, own]);
        return place === "drawer" ? undefined : ["link:0", NAVIGATION_SEPARATOR, "app:sheet", "app:calendar"];
      },
    },
  };
  try {
    assert.equal(installPack(pack), true);
    assert.deepEqual(ids(arrangeNavigation("launcher", entries)), ["link:0", "separator", "app:sheet"], "the two apps it leaves out are not drawn");
    assert.deepEqual(ids(arrangeNavigation("launcher", entries)), ["link:0", "separator", "app:sheet"]);
    assert.deepEqual(ids(arrangeNavigation("drawer", entries)), ["app:drive", "app:doc", "app:sheet", "link:0"], "no answer keeps the platform's own");
    assert.deepEqual(asked[0], ["launcher", 4, ["app:drive", "app:doc", "app:sheet", "link:0"]]);
    assert.deepEqual(warnings, ['The interface pack "test" arranges the launcher: no entry "app:calendar".']);
  } finally {
    console.warn = warn;
  }
});

test("file manager views, actions, kinds and grouped links are arranged the same way", () => {
  const fileViews: NavigationEntry[] = [
    { id: "view:home", type: "view" },
    { id: "view:files", type: "view" },
    { id: "link:ext-a:0", type: "link", group: "ext-a" },
  ];
  const createEntries: NavigationEntry[] = [
    { id: "action:folder", type: "action" },
    { id: "kind:doc", type: "kind" },
  ];
  const pack: InterfacePack = {
    id: "custom", name: "Custom", version: "1.0.0", contract: INTERFACE_CONTRACT, reference: "docs/ui/",
    tokens: { stylesheet: "tokens.css", contexts: { theme: ["light"] } },
    arrange: {
      navigation(place, offered) {
        if (place === "files") return ["view:files", "view:home", NAVIGATION_SEPARATOR, ...offered.filter((entry) => entry.type === "link").map((entry) => entry.id)];
        if (place === "create") return ["kind:doc", NAVIGATION_SEPARATOR, "action:folder"];
      },
    },
  };
  assert.equal(installPack(pack), true);
  assert.deepEqual(ids(arrangeNavigation("files", fileViews)), ["view:files", "view:home", "separator", "link:ext-a:0"]);
  assert.deepEqual(ids(arrangeNavigation("create", createEntries)), ["kind:doc", "separator", "action:folder"]);
});
