import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("The identity pages' Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate the pages' names in the console's navigation, whose English is kept beside them in code.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.ok(id === "identity.app.connect.name" || id === "identity.app.agents.name" || id === "identity.app.security.name" || id === "identity.app.platform-link.name" || id === "identity.app.requests.name" || id === "identity.app.platform-task.name" || /^identity\.admin\./.test(id), id);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
