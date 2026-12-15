import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import catalog from "./messages.zh-CN.ts";

const chinese: Record<string, string> = catalog;

test("The Flows app's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate the names kept in English beside the code: the app, the kind of file, the Admin page, and
  // the templates, action descriptions and input schemas whose English the server supplies.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^flows\.(app|kind|admin|template|actionDescription|actionInput)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
