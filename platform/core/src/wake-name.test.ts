import assert from "node:assert/strict";
import { test } from "node:test";
import { addressedTask } from "./wake-name.ts";

test("addressedTask matches a direct address at the start of a clause in English and Chinese", () => {
  assert.equal(addressedTask("Mochi", "Mochi, what is on the agenda?"), "what is on the agenda?");
  assert.equal(addressedTask("Mochi", "Hey Mochi, summarize the Q3 plan."), "summarize the Q3 plan.");
  assert.equal(addressedTask("Mochi", "OK Mochi: mute Bob"), "mute Bob");
  assert.equal(addressedTask("Mochi", "Good point. Mochi, can you help?"), "can you help?");
  assert.equal(addressedTask("Mochi", "Mochi"), "");
  assert.equal(addressedTask("Mochi", "Hey Mochi."), "");
  assert.equal(addressedTask("Mochi", "I told Mochi about it yesterday."), undefined);
  assert.equal(addressedTask("Mochi", "Mochis are delicious."), undefined);
  assert.equal(addressedTask("Mochi", "Mochi's note is ready."), undefined);
  assert.equal(addressedTask("", "Hello everyone"), undefined);
  assert.equal(addressedTask("A.B", "AxB open the slides"), undefined);
  assert.equal(addressedTask("A.B", "A.B, open the slides"), "open the slides");
  assert.equal(addressedTask("\u5c0f\u5b87", "\u5c0f\u5b87\uff0c\u5e2e\u6211\u8bb0\u5f55\u4e00\u4e0b"), "\u5e2e\u6211\u8bb0\u5f55\u4e00\u4e0b");
  assert.equal(addressedTask("\u5c0f\u5b87", "\u5c0f\u5b87\u8bf7\u56de\u7b54\u8fd9\u4e2a\u95ee\u9898"), "\u8bf7\u56de\u7b54\u8fd9\u4e2a\u95ee\u9898");
  assert.equal(addressedTask("\u5c0f\u5b87", "\u90a3\u662f\u5c0f\u5b87\u6628\u5929\u53d1\u7684\u6587\u4ef6\u3002"), undefined);
});
