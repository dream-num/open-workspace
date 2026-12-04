import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { applyCaption, callLiveMessageSchema, captionSchema, type Caption, type SpokenInterpretation } from "./call-agent.ts";
import { callTranslationCapabilities, callTranslationEvents, LIVE_TRANSLATION_LANGUAGES, withCaptionTranslation } from "./call-translation.ts";

const ajv = new Ajv({ allErrors: false, allowUnionTypes: true });

test("withCaptionTranslation preserves original text and language alongside the translation (AGH-195, AGH-197)", () => {
  const original: Caption = { id: "c1", participant: "p-ada", text: "Hello everyone.", final: true, language: "en", position: 1, startAt: 1000, endAt: 2000 };
  const translated = withCaptionTranslation(original, { language: "zh-CN", text: "大家好。", from: "en" });
  assert.equal(translated.text, "Hello everyone.");
  assert.equal(translated.language, "en");
  assert.deepEqual(translated.translation, { language: "zh-CN", text: "大家好。", from: "en" });
  assert.equal(original.translation, undefined, "original caption object is not mutated");

  // applyCaption replaces a final caption without translation with its translated version, and ignores stale partials.
  let list = applyCaption([], original);
  list = applyCaption(list, translated);
  assert.equal(list.length, 1);
  assert.equal(list[0].translation?.text, "大家好。");
  list = applyCaption(list, { ...original, final: false, text: "Hello" });
  assert.equal(list[0].translation?.text, "大家好。", "partial never replaces final translated caption");
});

test("live caption and spoken interpretation schemas validate and reject malformed payloads", () => {
  const validCaption = ajv.compile(captionSchema);
  const validLive = ajv.compile(callLiveMessageSchema);

  const caption: Caption = {
    id: "c1", participant: "p-ada", text: "Ship on Friday.", final: true, language: "en", position: 1, startAt: 1000, endAt: 1500,
    translation: { language: "zh-CN", text: "周五发布。", from: "en" },
  };
  assert.equal(validCaption(caption), true, JSON.stringify(validCaption.errors));
  assert.equal(validLive({ type: "caption", caption }), true, JSON.stringify(validLive.errors));

  const interpretation: SpokenInterpretation = {
    captionId: "c1", participant: "p-ada", language: "zh-CN", text: "周五发布。", originalText: "Ship on Friday.",
    audio: "UklGRg==", mediaType: "audio/wav", machineInterpretation: true,
  };
  assert.equal(validLive({ type: "interpretation", interpretation }), true, JSON.stringify(validLive.errors));
  assert.equal(validLive({ type: "interpretation", interpretation: { ...interpretation, machineInterpretation: false } }), false);
});

test("all live translation capabilities have flat MCP-safe input schemas and declared events", () => {
  for (const definition of Object.values(callTranslationCapabilities)) {
    for (const forbidden of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(forbidden in definition.input, false, `${definition.id} must not expose top-level ${forbidden}`);
    }
    assert.ok(definition.description.length >= 80, `${definition.id} description is too short`);
  }
  assert.equal(callTranslationEvents.length, 1);
  assert.equal(callTranslationEvents[0].type, "meet.translation.changed");
  assert.ok(LIVE_TRANSLATION_LANGUAGES.some((entry) => entry.tag === "zh-CN"));
  assert.ok(LIVE_TRANSLATION_LANGUAGES.some((entry) => entry.tag === "en"));
});
