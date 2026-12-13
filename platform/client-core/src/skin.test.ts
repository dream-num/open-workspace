import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { offContract, skinAttributes, skinClasses, styledAttributes, styledClasses } from "./skin.ts";

/*
 * The skin's contract (U2): a skin styles the components' listed class names and data attributes and no others, and
 * the list names nothing no skin styles. The client core's stylesheets are read with every pack's `skin/` folder.
 */

const here = import.meta.dirname;
const root = join(here, "../../..");
function stylesheets(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : stylesheets(path);
    return entry.name.endsWith(".css") ? [path] : [];
  });
}
const packs = readdirSync(join(root, "interfaces"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => join(root, "interfaces", entry.name, "skin"));
const own = stylesheets(here);
const skins = packs.flatMap(stylesheets);

test("the check reads the class names and data attributes of selectors, and nothing else", () => {
  const css = `
    @layer ow-reset, ow-base, ow-frame;
    /* .commented { color: red } */
    @layer ow-frame {
      .ow-menu > .ow-menu-item[data-highlighted], .editor-shell:not(.menus-hidden) .editor-header { color: var(--ow-color-on-surface); }
      @media (max-width: 600px) { :root[data-form-factor="mobile"] .ph-bar { background: url("a.svg"); margin: .5px; } }
      .made-up-name { content: ".not-a-selector"; }
      [data-own-state] { opacity: 0.5; }
    }`;
  assert.deepEqual([...styledClasses(css)].sort(), ["editor-header", "editor-shell", "made-up-name", "menus-hidden", "ow-menu", "ow-menu-item", "ph-bar"]);
  assert.deepEqual([...styledAttributes(css)].sort(), ["data-form-factor", "data-highlighted", "data-own-state"]);
  assert.deepEqual(offContract(css), [".made-up-name", "[data-own-state]"]);
});

test("the list holds each name once, in order", () => {
  assert.deepEqual([...skinClasses], [...new Set(skinClasses)].sort());
  assert.deepEqual([...skinAttributes], [...new Set(skinAttributes)].sort());
});

test("every skin styles only what the components list", () => {
  assert.ok(own.length >= 1 && skins.length >= 5, "the client core's base stylesheets and the packs' skins are found");
  const off = [...own, ...skins].flatMap((path) => offContract(readFileSync(path, "utf8")).map((name) => `${relative(root, path)}: ${name}`));
  assert.deepEqual(off, [], "add a component's new class name or data attribute to skin.ts");
});

test("the list names nothing that no skin styles", () => {
  const css = [...own, ...skins].map((path) => readFileSync(path, "utf8"));
  const classes = new Set(css.flatMap((text) => [...styledClasses(text)]));
  const attributes = new Set(css.flatMap((text) => [...styledAttributes(text)]));
  assert.deepEqual([...skinClasses.filter((name) => !classes.has(name)), ...skinAttributes.filter((name) => !attributes.has(name))], []);
});
