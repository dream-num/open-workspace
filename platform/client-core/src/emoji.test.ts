import assert from "node:assert/strict";
import { test } from "node:test";
import { emojiProvider, registerEmojiProvider } from "./emoji.ts";

test("the emoji catalog is optional and follows the active workspace without loading artwork", () => {
  assert.equal(emojiProvider({}), undefined);
  const provider = {
    service: "chat",
    loadPicker: async () => assert.fail("unexpected picker request"),
    loadGlyph: async () => assert.fail("unexpected artwork request"),
  };
  registerEmojiProvider(provider);
  assert.equal(emojiProvider(undefined), undefined);
  assert.equal(emojiProvider(null), undefined);
  assert.equal(emojiProvider({ servicesOff: ["chat"] }), undefined);
  assert.equal(emojiProvider({ servicesOff: ["office"] }), provider);
  assert.equal(emojiProvider({}), provider);
});
