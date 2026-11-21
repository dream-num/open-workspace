import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Drive's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate names whose English is in a manifest: the app's, its kinds of file and its Admin page's.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^drive\.(app|kind|admin)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
