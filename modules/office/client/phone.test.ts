import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { Plugin, PluginCtor, Univer } from "@univerjs/core";
import { phonePlugins, pluginsForPhone, presetsForPhone, registerForPhone, type PhonePlugins } from "./phone.ts";

/*
 * The editors on a phone (MW2): each desktop plugin is swapped for its mobile part by name, a plugin without an
 * interface stays, and a desktop interface without a mobile part is left out (docs/design/clients.md, section 1).
 */
type Constructor = PluginCtor<Plugin>;
const fake = (pluginName: string) => ({ pluginName }) as unknown as Constructor;
const require = createRequire(import.meta.url);

test("a phone swaps an interface for its mobile part, keeps what draws nothing and leaves the rest out", () => {
  const workbench = fake("UNIVER_UI_PLUGIN"), mobileWorkbench = fake("UNIVER_MOBILE_UI_PLUGIN");
  const grid = fake("SHEET_UI_PLUGIN"), mobileGrid = fake("SHEET_UI_PLUGIN");
  const history = fake("UNIVER_SHEETS_HISTORY_UI_PLUGIN"), mobileHistory = fake("UNIVER_SHEETS_HISTORY_MOBILE_UI_PLUGIN");
  const core = fake("SHEET_PLUGIN"), notes = fake("SHEET_NOTE_UI_PLUGIN");
  const phone = phonePlugins([mobileGrid], { desktop: workbench, mobile: mobileWorkbench }, { desktop: history, mobile: mobileHistory });
  const config = { historyServerUrl: "/universer-api/history" };
  assert.deepEqual(pluginsForPhone(phone, [workbench, core, grid, [history, config], notes]),
    [mobileWorkbench, core, mobileGrid, [mobileHistory, config]]);
});

test("the native Docs and Sheets workbenches expose their compact editing history while desktop keeps its own toolbar", () => {
  const { UniverUIPlugin, UniverMobileUIPlugin } = require("@univerjs/ui") as typeof import("@univerjs/ui");
  const { UniverDocsCorePreset } = require("@univerjs/preset-docs-core") as typeof import("@univerjs/preset-docs-core");
  const { UniverSheetsCorePreset } = require("@univerjs/preset-sheets-core") as typeof import("@univerjs/preset-sheets-core");
  const phone = phonePlugins([], { desktop: UniverUIPlugin, mobile: UniverMobileUIPlugin });
  const container = "office-history";
  const presets = [
    UniverDocsCorePreset({ container, header: false, toolbar: false, footer: false }),
    UniverSheetsCorePreset({ container, header: true, toolbar: false, formulaBar: true }),
  ];
  for (const desktop of presets) {
    const original = desktop.plugins.find(entry => Array.isArray(entry) && entry[0] === UniverUIPlugin);
    assert.ok(Array.isArray(original));
    const [mounted] = presetsForPhone(phone, [desktop]);
    const compact = mounted.plugins.find(entry => Array.isArray(entry) && entry[0] === UniverMobileUIPlugin);
    assert.ok(Array.isArray(compact));
    assert.deepEqual(compact[1], { ...original[1], header: true, toolbar: true });
    assert.equal(original[1].toolbar, false);
    assert.equal(compact[1].container, container);
  }
});

test("an editor that registers plugins one by one registers their mobile parts on a phone", () => {
  const registered: [string, unknown][] = [];
  const univer = { registerPlugin: (plugin: Constructor, config?: unknown) => registered.push([plugin.pluginName, config]) };
  const phone: PhonePlugins = phonePlugins([fake("UNIVER_BOARDS_UI_PLUGIN")], { desktop: fake("UNIVER_UI_PLUGIN"), mobile: fake("UNIVER_MOBILE_UI_PLUGIN") });
  registerForPhone(univer as unknown as Univer, phone);
  univer.registerPlugin(fake("UNIVER_UI_PLUGIN"), { header: false });
  univer.registerPlugin(fake("UNIVER_BOARDS_UI_PLUGIN"));
  univer.registerPlugin(fake("UNIVER_INK_UI_PLUGIN"));
  univer.registerPlugin(fake("UNIVER_INK_PLUGIN"));
  assert.deepEqual(registered, [["UNIVER_MOBILE_UI_PLUGIN", { header: false }], ["UNIVER_BOARDS_UI_PLUGIN", undefined], ["UNIVER_INK_PLUGIN", undefined]]);
});

test("Sheets' version history takes Univer's mobile part on a phone, and Docs' is left out", async () => {
  const sheets = (await import("./phone.sheet.ts")).default;
  const docs = (await import("./phone.doc.ts")).default;
  const { UniverSheetsHistoryUIPlugin, UniverSheetsHistoryMobileUIPlugin } = await import("@univerjs-pro/sheets-history-ui");
  const { UniverDocsHistoryUIPlugin } = await import("@univerjs-pro/docs-history-ui");
  // Univer 1.6.0 names this mobile part apart from its desktop plugin: found only because it is paired.
  assert.notEqual(UniverSheetsHistoryMobileUIPlugin.pluginName, UniverSheetsHistoryUIPlugin.pluginName);
  const config = { univerContainerId: "univer-host", historyServerUrl: "/universer-api/history" };
  assert.deepEqual(pluginsForPhone(sheets, [[UniverSheetsHistoryUIPlugin, config]]), [[UniverSheetsHistoryMobileUIPlugin, config]]);
  assert.deepEqual(pluginsForPhone(docs, [[UniverDocsHistoryUIPlugin, config]]), []);
});

test("every mobile part is found by the name of the desktop plugin it replaces", async () => {
  for (const product of ["sheet", "doc", "base"]) {
    const phone: PhonePlugins = (await import(`./phone.${product}.ts`)).default;
    // A key that names a mobile plugin is never asked for: its mobile part needs a pair with its desktop plugin.
    assert.deepEqual([...phone.keys()].filter((name) => /MOBILE/i.test(name)), [], product);
  }
});

test("Docs formula and Board resources plugins map cleanly for mobile", async () => {
  const docs = (await import("./phone.doc.ts")).default;
  const { UniverDocsFormulaUIPlugin, UniverDocsFormulaMobileUIPlugin } = await import("@univerjs-pro/docs-formula-ui");
  const { UniverResourcesUIPlugin } = await import("@univerjs-pro/resources-ui");
  const { UniverBoardsResourcesUIPlugin, UniverBoardsResourcesMobileUIPlugin } = require("@univerjs-pro/boards-resources-ui") as typeof import("@univerjs-pro/boards-resources-ui");
  assert.deepEqual(pluginsForPhone(docs, [UniverDocsFormulaUIPlugin]), [UniverDocsFormulaMobileUIPlugin]);
  const board = phonePlugins([UniverResourcesUIPlugin, UniverBoardsResourcesMobileUIPlugin]);
  assert.deepEqual(
    pluginsForPhone(board, [UniverResourcesUIPlugin, UniverBoardsResourcesUIPlugin]),
    [UniverResourcesUIPlugin, UniverBoardsResourcesMobileUIPlugin],
  );
});

/*
 * What stays off a phone until a Univer release brings its mobile part. When an upgrade fails here, the feature has
 * one: add it to phone.<product>.ts, take it off this list and off the list in docs/design/clients.md.
 */
const leftOut: Record<string, string[]> = {
  Sheets: ["@univerjs/sheets-note-ui", "@univerjs-pro/sheets-pivot-chart-ui", "@univerjs-pro/sheets-slicer-ui"],
  "Docs and Smart Docs": ["@univerjs/docs-toc-ui", "@univerjs-pro/docs-sdt-ui", "@univerjs-pro/docs-history-ui"],
  Slides: ["@univerjs-pro/slides-history-ui"],
  "Smart tables": ["@univerjs-pro/bases-thread-comment-ui", "@univerjs-pro/bases-history-ui"],
  Whiteboards: ["@univerjs-pro/ink-ui", "@univerjs-pro/boards-latex-ui", "@univerjs-pro/boards-history-ui"],
};
// Packages that arrive through a preset, resolved from where the preset is installed.
const through: Record<string, string> = {
  "@univerjs/sheets-note-ui": "@univerjs/preset-sheets-note",
  "@univerjs-pro/sheets-pivot-chart-ui": "@univerjs/preset-sheets-advanced",
  "@univerjs-pro/sheets-slicer-ui": "@univerjs/preset-sheets-advanced",
};

test("the installed Univer has no mobile part for what a phone leaves out", () => {
  for (const [product, packages] of Object.entries(leftOut)) {
    for (const name of packages) {
      const from = through[name] ? createRequire(require.resolve(through[name])) : require;
      const exports = Object.keys(from(name) as object);
      assert.ok(exports.some((key) => /UIPlugin$/.test(key)), `${name} has a desktop interface`);
      assert.deepEqual(exports.filter((key) => /Mobile\w*Plugin$/.test(key)), [], `${product}: ${name} has a mobile part now`);
    }
  }
});
