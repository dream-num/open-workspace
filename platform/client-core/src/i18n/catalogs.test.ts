import assert from "node:assert/strict";
import { test } from "node:test";
import { grantActs } from "@open-workspace/core/grant";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./zh-CN.ts";

test("every grant act has a consent phrase in English and Chinese (AGP-030)", () => {
  const prefix = "workspace.grantAct.";
  const expected = [...grantActs, "other"].map(act => prefix + act).sort();
  for (const catalog of [english, chinese]) {
    assert.deepEqual(Object.keys(catalog).filter(id => id.startsWith(prefix)).sort(), expected);
  }
});

test("the workspace's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept beside them in code: the names of the sample files.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^workspace\.sample\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
