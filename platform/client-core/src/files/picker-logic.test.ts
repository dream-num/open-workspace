import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileAccess, WorkspaceFile } from "@open-workspace/core/files";
import { found, offered, remaining, rowsOf, toggle, trail, unchoosable, uploads, usable } from "./picker-logic.ts";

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
  // Upload is offered only where the app named a folder and takes uploads.
  assert.equal(uploads({}, true), true);
  assert.equal(uploads({}, false), false);
  assert.equal(uploads({ kinds: ["doc"] }, true), false);
});
