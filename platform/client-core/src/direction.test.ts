import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { physicalSides } from "./direction.ts";

/*
 * The client core's stylesheets, and every interface pack's skin, turn with the reading direction (G5; GLB-044;
 * GAT-23): none names a physical left or right, apart from declarations marked as physical on purpose. `voice/` is left
 * to the package that builds it. A pack's skin is checked here because the packs have no test run of their own.
 */

const here = import.meta.dirname;
const root = join(here, "../../..");
const skins = readdirSync(join(root, "interfaces"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(root, "interfaces", entry.name, "skin")))
  .map((entry) => join(root, "interfaces", entry.name, "skin"));
function stylesheets(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "voice" || entry.name === "node_modules" ? [] : stylesheets(path);
    return entry.name.endsWith(".css") ? [path] : [];
  });
}

test("GAT-23: the check finds every way a stylesheet names a physical side, and no logical one", () => {
  const physical = `
    .a { margin-left: 4px; padding-right: 8px; border-left: 1px solid red; border-right-color: blue; }
    .b { left: 0; right: 12px; text-align: left; float: right; border-top-left-radius: 4px; }
    .c { padding: 0 12px 0 16px; margin: 1px 2px 3px 4px !important; inset: 0 auto 0 0; border-radius: 0 8px 8px 0; }
    @media (max-width: 600px) { .d { text-align: right; } }`;
  assert.deepEqual(physicalSides(physical), [
    ".a { margin-left: 4px }", ".a { padding-right: 8px }", ".a { border-left: 1px solid red }", ".a { border-right-color: blue }",
    ".b { left: 0 }", ".b { right: 12px }", ".b { text-align: left }", ".b { float: right }", ".b { border-top-left-radius: 4px }",
    ".c { padding: 0 12px 0 16px }", ".c { margin: 1px 2px 3px 4px }", ".c { inset: 0 auto 0 0 }", ".c { border-radius: 0 8px 8px 0 }",
    ".d { text-align: right }",
  ]);
  const logical = `
    .a { margin-inline-start: 4px; padding-inline: 16px 12px; border-inline-start: 1px solid red; inset-inline-end: 12px; text-align: start; }
    .b { padding: 0 12px; margin: 4px 8px 4px 8px; inset: 0; border-radius: 8px 8px 0 0; border-start-end-radius: 4px; text-align: center; }
    .c { padding: 0 calc(8px + 4px) 0 calc(8px + 4px); top: 0; bottom: 0; border-top: 1px solid; transition: left .2s; }
    /* A comment that says margin-left: 4px; is not a declaration. */
    .d { left: 50%; /* physical: centred with translate */ translate: -50% 0; }`;
  assert.deepEqual(physicalSides(logical), []);
  // The mark excuses the one declaration it stands behind, and no other.
  assert.deepEqual(physicalSides(".e { left: 50%; /* physical: centred */ right: 0; }"), [".e { right: 0 }"]);
});

test("GAT-23: no stylesheet of the client core or of a pack's skin names a physical left or right", () => {
  const files = [here, ...skins].flatMap(stylesheets);
  assert.ok(files.length >= 5, "the stylesheets were found");
  assert.ok(skins.length >= 1, "the packs' skins were found");
  const found = files.flatMap((file) => physicalSides(readFileSync(file, "utf8")).map((declaration) => `${relative(root, file)}: ${declaration}`));
  assert.deepEqual(found, []);
});
