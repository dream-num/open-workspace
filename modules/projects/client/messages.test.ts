import assert from "node:assert/strict";
import { test } from "node:test";
import { projectCommunicationKinds } from "@open-workspace/client-core/project-communication";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("every supported project communication source has a label in both languages", () => {
  for (const kind of projectCommunicationKinds) {
    const id = `projects.communication.kind.${kind}` as const;
    assert.ok(english[id], id);
    assert.ok(chinese[id], id);
  }
});

test("Projects's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept in code: the app's name and what it does.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^projects\.(app|kind|template|menu)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});
