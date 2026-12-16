import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import { approvalFieldTypes, approvalStarterTemplates } from "@open-workspace/core/approvals";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Approvals's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept in code: the app's name and description.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^approvals\.(app|kind|template|menu|admin)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("the designer names all current and legacy field types and starter categories", () => {
  const ids = [
    ...approvalFieldTypes.map(type => `approvals.fieldType.${type}`),
    ...approvalStarterTemplates.map(starter => `approvals.category.${starter.category}`),
    "approvals.category.general",
  ];
  for (const catalog of [english, chinese] as Record<string, string>[]) {
    for (const id of ids) assert.ok(catalog[id]?.trim(), id);
  }
});
