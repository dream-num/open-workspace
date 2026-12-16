import assert from "node:assert/strict";
import { test } from "node:test";
import { notifyLevels } from "@open-workspace/chat-contracts";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("Chat's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept in code: the app's name and what it does.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^chat\.(app|kind|template|menu|admin)\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("CHAT-032: every notification level has a name and explanation in both languages", () => {
  for (const catalog of [english, chinese]) {
    assert.ok(catalog["chat.notify.on"]);
    assert.ok(catalog["chat.sections.mute"]);
    assert.ok(catalog["chat.sections.unmute"]);
    for (const level of notifyLevels) {
      assert.ok(catalog[`chat.notify.${level}`]);
      assert.ok(catalog[`chat.notify.${level}Means`]);
    }
  }
});
