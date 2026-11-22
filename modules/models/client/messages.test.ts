import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import catalog from "./messages.zh-CN.ts";

const chinese: Record<string, string> = catalog;

test("The AI models pages' Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate the pages' names in the console's navigation, whose English is kept beside them in code.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^models\.admin\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
