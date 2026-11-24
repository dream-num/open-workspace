import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeActions } from "@open-workspace/sites-contracts";
import { bridgeScript } from "./bridge.ts";

test("the bridge's script is JavaScript a page can run, and asks only what the bridge answers", () => {
  // Parsed, not run: it needs a page around it.
  assert.doesNotThrow(() => new Function(bridgeScript));
  const listed = /const ACTIONS = (\[[^\]]+\]);/.exec(bridgeScript);
  assert.deepEqual(JSON.parse(listed![1]), [...bridgeActions]);
  // What comes from a sheet is put into the page as text, never as markup.
  assert.equal(/innerHTML|insertAdjacentHTML|document\.write/.test(bridgeScript), false);
});
