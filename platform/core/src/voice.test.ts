import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_VOICE_SHORTCUT, insertTranscript, joinTranscript, normalizeVoiceShortcut, readVoiceClientMessage, speechExcerpt, VOICE_SHORTCUT_OFF, VOICE_VERSION } from "./voice.ts";

test("finals are joined with a space where words are spaced and with nothing in Chinese and Japanese (VOI-009, VAT-13)", () => {
  assert.equal(joinTranscript(["Let's meet", "on Friday."], "en-US"), "Let's meet on Friday.");
  assert.equal(joinTranscript([" Hello ", "", "world"], undefined), "Hello world");
  // Chinese mixed with English terms: Chinese punctuation is kept and no space separates Chinese words.
  assert.equal(joinTranscript(["我们明天用 React 写页面，", "然后开会。"], "zh-CN"), "我们明天用 React 写页面，然后开会。");
  assert.equal(joinTranscript(["今日は", "晴れです。"], "ja-JP"), "今日は晴れです。");
  // A Chinese piece in a session of a spaced language still takes no space beside its characters.
  assert.equal(joinTranscript(["We ship", "下周。", "Then rest."], "en-US"), "We ship下周。Then rest.");
});

test("spoken text lands where the cursor was, and what was typed before is kept (VOI-002)", () => {
  assert.deepEqual(insertTranscript("", "", " Hello there. ", "en-US"), { text: "Hello there.", cursor: 12 });
  assert.deepEqual(insertTranscript("Dear Ada,", "Thanks.", "the report is late.", "en-US"), { text: "Dear Ada, the report is late. Thanks.", cursor: 29 });
  assert.deepEqual(insertTranscript("One ", " three", "two", "en-US"), { text: "One two three", cursor: 7 });
  assert.deepEqual(insertTranscript("Wait", ", please", "a moment", "en-US"), { text: "Wait a moment, please", cursor: 13 });
  assert.deepEqual(insertTranscript("你好，", "再见。", "明天开会", "zh-CN"), { text: "你好，明天开会再见。", cursor: 7 });
  assert.deepEqual(insertTranscript("Kept", "", "  ", "en-US"), { text: "Kept", cursor: 4 });
});

test("a client's text messages are start, stop and cancel, and anything else says what is wrong", () => {
  const start = { type: "start", ticket: "t1", format: "pcm16", version: VOICE_VERSION };
  assert.deepEqual(readVoiceClientMessage(JSON.stringify(start)), { message: { ...start, sampleRate: 16_000 } });
  assert.deepEqual(readVoiceClientMessage('{"type":"stop","ending":"review","later":1}'), { message: { type: "stop", ending: "review" } });
  assert.deepEqual(readVoiceClientMessage('{"type":"stop"}'), { message: { type: "stop" } });
  assert.deepEqual(readVoiceClientMessage('{"type":"cancel"}'), { message: { type: "cancel" } });
  for (const [text, problem] of [
    ["not json", /JSON object/], ["[]", /JSON object/], ['{"type":"listen"}', /start, stop or cancel/],
    [JSON.stringify({ ...start, ticket: "" }), /ticket/], [JSON.stringify({ ...start, format: "opus" }), /pcm16/],
    [JSON.stringify({ ...start, sampleRate: 48_000 }), /16000 Hz/], [JSON.stringify({ ...start, version: 2 }), /version 1/],
    ['{"type":"stop","ending":"shout"}', /send or review/],
  ] as const) {
    const read = readVoiceClientMessage(text);
    assert.ok("problem" in read && problem.test(read.problem), text);
  }
});

test("mixed speech keeps word boundaries, supplementary Han characters and punctuation", () => {
  assert.equal(joinTranscript(["请用 Open", "Workspace", "测试。"], "zh-CN"), "请用 Open Workspace测试。");
  assert.equal(joinTranscript(["A", "𠀀", "B"], "en-US"), "A𠀀B");
  assert.equal(joinTranscript(["Friday", ".", "Monday"], "en"), "Friday. Monday");
  assert.equal(joinTranscript(["안녕", "하세요"], "ko"), "안녕하세요");
});

test("a server session carries everything the client needs to connect", async () => {
  const { Ajv } = await import("ajv");
  const { voiceSessionStartSchema, voiceClientMessageSchema } = await import("./voice.ts");
  const ajv = new Ajv();
  const session = { session: "s", language: "en", maxSeconds: 90, silenceSeconds: 0, ending: "review" };
  assert.ok(ajv.validate(voiceSessionStartSchema, { ...session, engine: "device" }));
  assert.ok(!ajv.validate(voiceSessionStartSchema, { ...session, engine: "server" }));
  assert.ok(ajv.validate(voiceSessionStartSchema, { ...session, engine: "server", ticket: "t", expiresAt: 5000, partials: false }));
  const start = { type: "start", format: "pcm16", version: 1 };
  for (const ticket of ["", "t".repeat(201), "𠀀".repeat(200), "𠀀".repeat(201), "allowed"]) {
    const message = { ...start, ticket };
    assert.equal(ajv.validate(voiceSessionStartSchema, { ...session, engine: "server", ticket, expiresAt: 5000, partials: false }), ajv.validate(voiceClientMessageSchema, message));
    assert.equal(ajv.validate(voiceClientMessageSchema, message), "message" in readVoiceClientMessage(JSON.stringify(message)));
  }
});

test("a text longer than a voice reads at once is cut where a sentence ends, and says that it was cut (VOI-022)", () => {
  assert.deepEqual(speechExcerpt("  The total is 1300.  ", 100), { text: "The total is 1300.", complete: true });
  const long = "One sentence here. Another one follows it. And a third that will not fit in what is read.";
  assert.deepEqual(speechExcerpt(long, 50), { text: "One sentence here. Another one follows it.", complete: false });
  // No sentence ends near the limit: the cut falls between two words, or at the limit where there are none.
  assert.deepEqual(speechExcerpt("alpha beta gamma delta epsilon zeta eta theta", 32), { text: "alpha beta gamma delta epsilon", complete: false });
  assert.deepEqual(speechExcerpt("x".repeat(40), 30), { text: "x".repeat(30), complete: false });
  assert.deepEqual(speechExcerpt("\u7b2c\u4e00\u53e5\u8bdd\u5728\u8fd9\u91cc\u3002\u7b2c\u4e8c\u53e5\u8bdd\u5f88\u957f\u5f88\u957f", 9), { text: "\u7b2c\u4e00\u53e5\u8bdd\u5728\u8fd9\u91cc\u3002", complete: false });
});

test("voice push-to-talk shortcuts normalize valid modifiers and combos while refusing bare typing keys", () => {
  assert.equal(normalizeVoiceShortcut(DEFAULT_VOICE_SHORTCUT), "AltRight");
  assert.equal(normalizeVoiceShortcut(VOICE_SHORTCUT_OFF), "off");
  assert.equal(normalizeVoiceShortcut("ShiftRight"), "ShiftRight");
  assert.equal(normalizeVoiceShortcut("F8"), "F8");
  assert.equal(normalizeVoiceShortcut("Alt+Space"), "Alt+Space");
  assert.equal(normalizeVoiceShortcut("Shift+Control+Period"), "Control+Shift+Period");
  assert.equal(normalizeVoiceShortcut("Meta+Alt+KeyV"), "Alt+Meta+KeyV");
  for (const invalid of ["", "Space", "KeyA", "Enter", "Escape", "Tab", "Alt+AltRight", "Alt+Alt+Space", "Control+Meta+Alt+Shift+Space", "UnknownKey"]) {
    assert.equal(normalizeVoiceShortcut(invalid), undefined, invalid);
  }
});
