import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Admin's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate names whose English stays beside them in code: the app's and the console's own sections,
  // pages and services. Each module's display name and settings labels live in that module's own metadata and catalog.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^admin\.(app|section|admin|service)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
