import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import menus from "./menus.zh-CN.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("the editors' Chinese catalogs have every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept beside them in code: names of apps, kinds of file and
  // templates, template content and watermarks, the name of the module's Admin page, and the menus. None takes an argument.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^office\.(app|kind|template|watermark)\.|^office\.admin\.[\w.-]+\.name$/);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
  for (const [id, text] of Object.entries(menus)) {
    assert.match(id, /^office\.menu\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("template library status labels cover both catalogs", () => {
  for (const messages of [english, chinese] as Record<string, string>[]) {
    for (const [group, states] of Object.entries({
      "library.queue": ["pending", "working", "done", "failed"],
      "library.cover": ["queued", "unavailable", "failed"],
      "docMgmt.status": ["published", "archived"],
      library: ["department", "organization", "deployment"],
    })) {
      for (const state of states) {
        const key = `office.admin.${group}.${state}`;
        assert.ok(messages[key], key);
      }
    }
  }
});

test("every Office menu and submenu action declares an icon and a Chinese label", () => {
  const iconSource = readFileSync(new URL("../../../platform/client-core/src/ui/menuIcons.ts", import.meta.url), "utf8");
  const iconIds = new Set([...iconSource.matchAll(/"([a-z0-9.-]+)":\s*[A-Z]/g)].map((m) => m[1]));
  const prefixIcons = [...iconSource.matchAll(/id\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]);
  const hasIcon = (id: string) => iconIds.has(id) || prefixIcons.some((prefix) => id.startsWith(prefix));
  const menuRecord = menus as Record<string, string>;

  const menuFiles = ["shared.ts", "sheet.menus.ts", "doc.menus.ts", "slide.menus.ts", "base.ts", "board.ts", "pdf.ts"];
  const topMenus = new Set(["file", "edit", "view", "insert", "format", "data", "slide", "arrange", "tools", "help"]);
  const literalLists = [
    /^file\.language\./, /^view\.zoom\./, /^format\.size\./, /^format\.text\.size\.\d/,
    /^format\.spacing\.(single|double|1\.15|1\.5)$/, /^format\.lists\.(ordered|bullet)\./,
  ];
  const dynamicLabelIds = new Set(["data.filter", "format.spacing.before", "format.spacing.after"]);

  const missingIcons: string[] = [];
  const missingLabels: string[] = [];

  for (const file of menuFiles) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    const found = new Set<string>();
    for (const m of src.matchAll(/\bid:\s*"([a-z][a-z0-9-]*\.[a-z0-9.-]+)"/g)) found.add(m[1]);
    for (const m of src.matchAll(/\b(?:command|commandEntry|unavailable)\([^,]*,\s*"([a-z][a-z0-9-]*\.[a-z0-9.-]+)"/g)) found.add(m[1]);
    for (const m of src.matchAll(/\b(?:command|unavailable)\(\s*"([a-z][a-z0-9-]*\.[a-z0-9.-]+)"/g)) found.add(m[1]);

    for (const id of found) {
      if (topMenus.has(id) || id.startsWith("tool.") || id.startsWith("action.")) continue;
      if (literalLists.some((pattern) => pattern.test(id))) continue;
      if (!hasIcon(id)) missingIcons.push(`${file}: ${id}`);
      if (!dynamicLabelIds.has(id) && !menuRecord[`office.menu.${id}`]) missingLabels.push(`${file}: ${id}`);
    }
  }
  assert.deepEqual(missingIcons, []);
  assert.deepEqual(missingLabels, []);
});
