import assert from "node:assert/strict";
import { test } from "node:test";
import { compareCatalogs } from "@open-workspace/intl/messages";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

test("server messages have matching Chinese translations and ICU arguments (GLB-021)", async () => {
  assert.deepEqual(await compareCatalogs(english, chinese), []);
});
