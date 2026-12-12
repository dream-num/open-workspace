import assert from "node:assert/strict";
import { test } from "node:test";
import { imageEmojiUrl } from "@open-workspace/chat-contracts";
import { text } from "@open-workspace/intl/text";
import { emojiName, findEmoji, imagePage, tones, withTone, type EmojiGroup } from "./emoji-catalog.ts";
import data from "./emoji-data.json" with { type: "json" };

test("CHAT-010, CHAT-012: every keyboard entry and tone is one glyph within Chat's reaction limit", () => {
  const glyphs = (Object.keys(data) as EmojiGroup[]).flatMap((group) => findEmoji(group, ""));
  assert.equal(glyphs.length, 1906);
  assert.equal(new Set(glyphs).size, glyphs.length);
  const variants = new Set(glyphs.flatMap((glyph) => tones.map((tone) => withTone(glyph, tone))));
  assert.equal(variants.size, 3486);
  for (const value of variants) {
    assert.equal(text.count(value), 1, value);
    assert.ok([...value].length <= 8, value);
  }
  assert.equal(withTone("👩‍💻", "🏾"), "👩🏾‍💻");
  assert.equal(withTone("✌️", "🏽"), "✌🏽");
  assert.equal(withTone("❤️", "🏿"), "❤️");
});

test("animated and 3D pages use unique, searchable artwork with stable message URLs", () => {
  for (const pack of ["anim", "3d"] as const) {
    const groups = (["faces", "gestures", "moods", "party"] as const).map(group => imagePage(pack, group));
    assert.ok(groups.every(group => group.length === 20));
    const all = groups.flat();
    assert.equal(new Set(all.map(imageEmojiUrl)).size, 80);
    assert.ok(all.every(token => imageEmojiUrl(token) && emojiName(token, "zh-CN") !== token));
    assert.deepEqual(imagePage(pack, "featured"), groups.flatMap(group => group.slice(0, 5)));
  }
  assert.equal(imageEmojiUrl(":fluent_fire:"), imageEmojiUrl(":3d_fire:"));
  assert.equal(imageEmojiUrl(":blob_wave:"), imageEmojiUrl(":anim_wave:"));
  assert.equal(imageEmojiUrl(":anim_fire:"), undefined);
  assert.ok(findEmoji("featured", "火箭").includes(":3d_rocket:"));
  assert.ok(findEmoji("featured", "火箭").includes(":anim_blastoff:"));
});

test("emoji search crosses categories, ranks exact names first and accepts both languages", () => {
  assert.equal(findEmoji("faces", " Rocket ")[0], "🚀");
  assert.equal(findEmoji("featured", "火箭")[0], "🚀");
  assert.ok(findEmoji("objects", "赞").includes("👍"));
  assert.ok(findEmoji("featured", "party popper").includes("🎉"));
  assert.equal(findEmoji("featured", "🏳️‍🌈")[0], "🏳️‍🌈");
  assert.equal(emojiName("🚀", "zh-CN"), "火箭");
  assert.deepEqual(findEmoji("flags", "zzzzzzzzzz"), []);
});
