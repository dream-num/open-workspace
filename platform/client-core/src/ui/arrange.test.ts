import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, arrangementOf, commandCatalog, type EditorArrangement } from "./arrange.ts";
import type { MenuGroup } from "./menu";
import type { ToolEntry } from "./Toolbar";

/*
 * Commands apart from their arrangement (U2). An editor's declared menus are its commands and its own arrangement;
 * a pack's arrangement places the same commands elsewhere, and what it names that is not there is left out and said.
 */

type Context = { bold: boolean };
const icon = (() => null) as unknown as Extract<ToolEntry<Context>, { type: "button" }>["icon"];
const run = () => undefined;
const menus: MenuGroup<Context>[] = [
  { id: "file", label: "File", entries: [{ id: "file.new", label: "New", run }, "separator", { id: "file.print", label: "Print", run, shortcut: "Mod+P" }] },
  { id: "format", label: "Format", entries: [
    { id: "format.text", label: "Text", children: [{ id: "format.bold", label: "Bold", run, checked: (context) => context.bold }, { id: "format.italic", label: "Italic", run }] },
    { id: "format.clear", label: "Clear formatting", reason: "planned" },
  ] },
];
const toolbar: ToolEntry<Context>[] = [
  { type: "button", id: "tool.undo", label: "Undo", icon, run }, "separator", { type: "button", id: "tool.bold", label: "Bold", icon, run },
];
const actions: ToolEntry<Context>[] = [{ type: "button", id: "action.present", label: "Slideshow", icon, run }];

test("the catalog holds every command by id, submenus and tools included", () => {
  const catalog = commandCatalog(menus, toolbar, actions);
  assert.deepEqual([...catalog.menu.keys()], ["file.new", "file.print", "format.text", "format.bold", "format.italic", "format.clear"]);
  assert.deepEqual([...catalog.tool.keys()], ["tool.undo", "tool.bold", "action.present"]);
  assert.deepEqual(catalog.duplicates, []);
  assert.equal(catalog.menu.get("format.bold"), (menus[1].entries[0] as { children: unknown[] }).children[0]);
});

test("an editor's own arrangement places every command where it declared it", () => {
  const own = arrangementOf(menus, toolbar, actions);
  assert.deepEqual(own, {
    menus: [
      { id: "file", label: "File", entries: ["file.new", "separator", "file.print"] },
      { id: "format", label: "Format", entries: [{ id: "format.text", entries: ["format.bold", "format.italic"] }, "format.clear"] },
    ],
    toolbar: ["tool.undo", "separator", "tool.bold"],
    actions: ["action.present"],
  });
  const placed = arrange(own, commandCatalog(menus, toolbar, actions));
  assert.deepEqual(placed.problems, []);
  assert.deepEqual(placed.menus, menus);
  assert.deepEqual(placed.toolbar, toolbar);
  assert.deepEqual(placed.actions, actions);
});

test("a pack's arrangement places the same commands elsewhere, with their own behavior", () => {
  const ribbon: EditorArrangement = {
    menus: [{ id: "home", label: "Home", entries: ["format.bold", "format.italic", "separator", "format.clear"] }],
    toolbar: ["tool.bold"],
    actions: [],
  };
  const placed = arrange(ribbon, commandCatalog(menus, toolbar, actions));
  assert.deepEqual(placed.problems, []);
  assert.deepEqual(placed.menus.map((group) => group.entries.map((entry) => entry === "separator" ? entry : entry.id)),
    [["format.bold", "format.italic", "separator", "format.clear"]]);
  const bold = placed.menus[0].entries[0];
  assert.ok(bold !== "separator" && bold.checked?.({ bold: true }) === true, "the command keeps its state");
  const clear = placed.menus[0].entries[3];
  assert.ok(clear !== "separator" && clear.run === undefined && clear.reason === "planned", "and why it is unavailable");
  assert.deepEqual(placed.toolbar.map((entry) => entry === "separator" ? entry : entry.id), ["tool.bold"]);
});

test("what an arrangement names that is not there is left out and reported, with the dividers it leaves alone", () => {
  const placed = arrange({
    menus: [
      { id: "file", label: "File", entries: ["separator", "file.share", "separator", "separator", "file.print", "separator"] },
      { id: "gone", label: "Gone", entries: ["nothing.here"] },
      { id: "format", label: "Format", entries: [{ id: "format.text", entries: ["format.underline"] }, { id: "format.size", entries: ["format.bold"] }] },
    ],
    toolbar: ["separator", "tool.redo", "separator", "tool.undo", "separator"],
    actions: ["action.present", "action.share"],
  }, commandCatalog(menus, toolbar, actions));
  assert.deepEqual(placed.menus.map((group) => [group.id, group.entries.map((entry) => entry === "separator" ? entry : entry.id)]),
    [["file", ["file.print"]]]);
  assert.deepEqual(placed.toolbar.map((entry) => entry === "separator" ? entry : entry.id), ["tool.undo"]);
  assert.deepEqual(placed.actions.map((entry) => entry === "separator" ? entry : entry.id), ["action.present"]);
  assert.deepEqual(placed.problems, [
    'file: no command "file.share"',
    'gone: no command "nothing.here"',
    'format › format.text: no command "format.underline"',
    'format: the submenu "format.text" has nothing left in it',
    'format: no command "format.size"',
    'toolbar: no command "tool.redo"',
    'actions: no command "action.share"',
  ]);
});

test("a command declared twice is placed once and named when an arrangement asks for it", () => {
  const twice: MenuGroup<Context>[] = [...menus, { id: "extra", label: "Extra", entries: [{ id: "file.print", label: "Print again", run }] }];
  const catalog = commandCatalog(twice, toolbar);
  assert.deepEqual(catalog.duplicates, ["file.print"]);
  const placed = arrange({ menus: [{ id: "file", label: "File", entries: ["file.print"] }], toolbar: [], actions: [] }, catalog);
  assert.equal((placed.menus[0].entries[0] as { label: string }).label, "Print");
  assert.deepEqual(placed.problems, ['file: "file.print" is declared more than once; the first is placed']);
});
