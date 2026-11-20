import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Admin's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate names whose English comes from elsewhere: the app's, the modules', each setting's label and
  // description, which the server declares, and the console's sections, pages and services, kept in code.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^admin\.(app|module|setting|section|admin|service)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
