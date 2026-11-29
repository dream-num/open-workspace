import assert from "node:assert/strict";
import { test } from "node:test";
import { LocaleType } from "@univerjs/core";
import { packLanguage, univerLocale } from "./commands.ts";
import { directionOf, univerRegion } from "./locale.ts";

/* The format region reaches Univer as the nearest `region` it has, by language and script, then region (G6). */
test("a format region becomes the nearest Univer region, never across scripts", () => {
  assert.equal(univerRegion("de-DE"), LocaleType.DE_DE);
  assert.equal(univerRegion("en-GB"), LocaleType.EN_US);
  assert.equal(univerRegion("de-AT"), LocaleType.DE_DE);
  assert.equal(univerRegion("pt-PT"), LocaleType.PT_BR);
  // Hong Kong writes Traditional Chinese: it is zh-HK, and Singapore's Simplified Chinese is zh-CN, never zh-TW.
  assert.equal(univerRegion("zh-HK"), LocaleType.ZH_HK);
  assert.equal(univerRegion("zh-SG"), LocaleType.ZH_CN);
  assert.equal(univerRegion("sw-KE"), undefined);
  assert.equal(univerRegion("not a tag"), undefined);
});

test("Univer's interface turns with the interface language", () => {
  assert.equal(directionOf("ar-SA"), "rtl");
  assert.equal(directionOf("zh-CN"), "ltr");
});

test("Office requests a mounted editor language only when its native packs are wired", () => {
  for (const tag of ["ja-JP", "zh-TW", "ko-KR", "fr-FR", "es-ES", "de-DE", "pt-BR", "ar-SA"]) assert.equal(packLanguage(tag), tag);
  assert.equal(univerLocale("ja-JP"), LocaleType.JA_JP);
  assert.equal(univerLocale("zh-CN"), LocaleType.ZH_CN);
  assert.equal(univerLocale("de-DE"), LocaleType.DE_DE);
  assert.equal(univerLocale("ar-SA"), LocaleType.AR_SA);
  assert.equal(univerLocale("it-IT"), LocaleType.EN_US);
});
