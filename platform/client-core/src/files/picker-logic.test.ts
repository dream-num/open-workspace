import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileAccess, WorkspaceFile } from "@open-workspace/core/files";
import { DRAWN, drawnFor, found, moved, offered, remaining, room, rowsOf, tabOf, toggle, trail, unchoosable, unreached, uploads, usable } from "./picker-logic.ts";

type File = WorkspaceFile & Partial<FileAccess>;
const me = { id: "ada", me: true };
const other = { id: "grace", name: "Grace", me: false };
const file = (id: string, more: Partial<File> = {}): File => ({ id, name: id, kind: "doc", parentId: null, createdAt: 1, modifiedAt: 1, owner: me, ...more });
const files: File[] = [
  file("folder", { kind: "folder", name: "Plans", modifiedAt: 2 }),
  file("plan", { name: "Plan", parentId: "folder", openedAt: 50 }),
  file("sheet", { kind: "sheet", name: "Budget", modifiedAt: 40 }),
  file("photo", { kind: "upload", name: "Photo.png", savedAt: 30 }),
  file("secret", { name: "Secret", protected: true, modifiedAt: 20 }),
  file("theirs", { name: "Their notes", owner: other, shared: true, modifiedAt: 60 }),
  file("drive", { kind: "project", name: "Team", driveId: "drive" }),
  file("in-drive", { name: "Roadmap", parentId: "drive", driveId: "drive", owner: other }),
  file("gone", { name: "Old", trashedAt: 5 }),
];

test("the tabs show what Google's picker shows, without Trash", () => {
  const all = usable(files);
  assert.ok(!all.some((entry) => entry.id === "gone"));
  const ids = (rows: File[]) => rows.map((entry) => entry.id);
  assert.deepEqual(ids(rowsOf("recent", all, {})), ["theirs", "plan", "sheet", "photo", "secret", "in-drive"]);
  assert.deepEqual(ids(rowsOf("mine", all, {})), ["folder", "sheet", "photo", "secret"]);
  assert.deepEqual(ids(rowsOf("mine", all, {}, "folder")), ["plan"]);
  assert.deepEqual(ids(rowsOf("shared", all, {})), ["theirs"]);
  assert.deepEqual(ids(rowsOf("drives", all, {})), ["drive"]);
  assert.deepEqual(ids(rowsOf("drives", all, {}, "drive")), ["in-drive"]);
  assert.deepEqual(trail(all, "folder").map((entry) => entry.id), ["folder"]);
  // Kinds: what the app does not take is left out, folders stay to be opened.
  assert.deepEqual(ids(rowsOf("mine", all, { kinds: ["sheet"] })), ["folder", "sheet"]);
  assert.deepEqual(ids(rowsOf("recent", all, { kinds: ["upload"] })), ["photo"]);
  // Search: every tab at once.
  assert.deepEqual(ids(found(all, {}, (name) => /plan/i.test(name))), ["plan", "folder"]);
});

test("a folder opened from a search or Recent is shown on the tab its path belongs to", () => {
  const all: File[] = [...files,
    file("inner", { kind: "folder", parentId: "folder" }),
    file("drive-folder", { kind: "folder", parentId: "drive", driveId: "drive", owner: me }),
    file("shared-folder", { kind: "folder", owner: other, shared: true }),
    file("in-shared", { kind: "folder", parentId: "shared-folder", owner: other }),
    file("theirs-in-mine", { kind: "folder", parentId: "folder", owner: other }),
    // Of a shared drive whose own entry is not in the list, and a folder whose parents the person may not read.
    file("far", { kind: "folder", parentId: "unseen", driveId: "elsewhere" }),
    file("alone", { kind: "folder", parentId: "hidden", owner: other }),
  ];
  const tab = (id: string) => tabOf(all, all.find((entry) => entry.id === id)!);
  assert.deepEqual(["folder", "inner", "theirs-in-mine"].map(tab), ["mine", "mine", "mine"]);
  assert.deepEqual(["drive", "drive-folder", "far"].map(tab), ["drives", "drives", "drives"]);
  assert.deepEqual(["shared-folder", "in-shared", "alone"].map(tab), ["shared", "shared", "shared"]);
});

test("a search finds everything that matches, and a long list is drawn in steps", () => {
  const many = Array.from({ length: 1234 }, (_, at) => file(`many-${at}`));
  assert.equal(found(many, {}, () => true).length, 1234);
  assert.equal(drawnFor(0), DRAWN);
  assert.equal(drawnFor(DRAWN - 1), DRAWN);
  assert.equal(drawnFor(DRAWN), 2 * DRAWN);
  assert.ok(drawnFor(1233) >= 1234);
});

test("the options hold: kinds, folders, protected files, one or many, and a limit", () => {
  const byId = (id: string) => files.find((entry) => entry.id === id)!;
  assert.equal(offered(byId("folder"), {}), false);
  assert.equal(offered(byId("folder"), { folders: true }), true);
  assert.equal(offered(byId("drive"), { folders: true }), false);
  assert.equal(unchoosable(byId("secret"), {}, []), "protected");
  assert.equal(unchoosable(byId("secret"), { protectedFiles: true }, []), undefined);
  assert.equal(unchoosable(byId("sheet"), { kinds: ["doc"] }, []), "kind");
  assert.equal(unchoosable(byId("plan"), { already: ["plan"] }, []), "already");
  // One: a new choice replaces the last. Many: up to the limit, counting what is there already.
  assert.deepEqual(toggle(["plan"], "sheet", {}), ["sheet"]);
  assert.deepEqual(toggle(["plan"], "plan", {}), []);
  const many = { multiple: true, limit: 3, already: ["photo"] };
  assert.deepEqual(toggle(toggle([], "plan", many), "sheet", many), ["plan", "sheet"]);
  assert.deepEqual(toggle(["plan", "sheet"], "theirs", many), ["plan", "sheet"]);
  assert.equal(unchoosable(byId("theirs"), many, ["plan", "sheet"]), "limit");
  assert.equal(unchoosable(byId("plan"), many, ["plan", "sheet"]), undefined, "a chosen one can still be taken back");
  assert.equal(remaining(many, ["plan"]), 1);
  assert.equal(remaining({}, ["plan"]), undefined);
  // One, with a limit of one: the choice can still be changed for another.
  const one = { limit: 1 };
  assert.equal(unchoosable(byId("sheet"), one, ["plan"]), undefined);
  assert.deepEqual(toggle(["plan"], "sheet", one), ["sheet"]);
  assert.equal(unchoosable(byId("sheet"), { limit: 1, already: ["plan"] }, []), "limit");
  // From the device come no more than there is room for.
  assert.equal(room({}, [], 3), 1);
  assert.equal(room({ multiple: true }, [], 3), 3);
  assert.equal(room(many, ["plan"], 3), 1);
  assert.equal(room(many, ["plan", "sheet"], 3), 0);
  // Upload is offered only where the app named a folder and takes uploads.
  assert.equal(uploads({}, true), true);
  assert.equal(uploads({}, false), false);
  assert.equal(uploads({ kinds: ["doc"] }, true), false);
});

test("the arrows move over the rows and stop at the ends", () => {
  assert.equal(moved("ArrowDown", 0, 3), 1);
  assert.equal(moved("ArrowDown", 2, 3), 2);
  assert.equal(moved("ArrowUp", 0, 3), 0);
  assert.equal(moved("Home", 2, 3), 0);
  assert.equal(moved("End", 0, 3), 2);
  assert.equal(moved("a", 0, 3), undefined);
  assert.equal(moved("End", 0, 0), undefined);
});

test("a request that failed on its way is told from what the server said", () => {
  assert.equal(unreached(new TypeError("Failed to fetch")), true);
  assert.equal(unreached(new DOMException("The file could not be read.", "NotReadableError")), true);
  assert.equal(unreached(new Error("There is no room left in this Drive.")), false);
});
