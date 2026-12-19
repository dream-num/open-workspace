import assert from "node:assert/strict";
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
