import assert from "node:assert/strict";
import { test } from "node:test";
import { grantActs } from "@open-workspace/core/grant";
import { argumentsOf, compareCatalogs } from "@open-workspace/intl/messages";
import { englishMessages, missingMessages, pickLocalized, setOrganizationTexts } from "./index.ts";
import english from "./messages.ts";
import chinese from "./zh-CN.ts";

test("every grant act has a consent phrase in English and Chinese (AGP-030)", () => {
  const prefix = "workspace.grantAct.";
  const expected = [...grantActs, "other"].map(act => prefix + act).sort();
  for (const catalog of [english, chinese]) {
    assert.deepEqual(Object.keys(catalog).filter(id => id.startsWith(prefix)).sort(), expected);
  }
});

test("the workspace's Chinese catalog has every message, with its English source's arguments (GLB-021)", async () => {
  const own = Object.fromEntries(Object.entries(chinese).filter(([id]) => id in english));
  assert.deepEqual(await compareCatalogs(english, own), []);
  // The others translate texts whose English is kept beside them in code: the names of the sample files.
  for (const [id, text] of Object.entries(chinese).filter(([id]) => !(id in english))) {
    assert.match(id, /^workspace\.sample\./);
    assert.equal((await argumentsOf(text)).size, 0, id);
  }
});

test("pickLocalized honors organization language packs, registers English sources, follows BCP-47 fallbacks, and reports missing translations (GLB-021, GLB-023, GLB-024)", async () => {
  try {
    // (a) Org language-pack override precedence + englishMessages() includes dynamic IDs.
    const overrideId = "admin.module.widgets";
    setOrganizationTexts({
      locale: "zh-CN",
      revision: "pack:zh-CN:1:abc",
      entries: new Map([[overrideId, { source: "Widgets", text: "自定义组件" }]]),
    });
    assert.equal(pickLocalized("Widgets", { "zh-CN": "组件" }, "zh-CN", overrideId), "自定义组件");
    const sources = await englishMessages();
    assert.equal(sources.get(overrideId), "Widgets");
    // Stale source falls back to the module's own catalog translation.
    assert.equal(pickLocalized("Widgets v2", { "zh-CN": "组件" }, "zh-CN", overrideId), "组件");
    setOrganizationTexts(undefined);

    // (b) BCP-47 fallback chains: zh-Hans-CN -> zh-CN, en-GB -> English.
    assert.equal(pickLocalized("Document tools", { "zh-CN": "文档工具" }, "zh-Hans-CN", "admin.module.office"), "文档工具");
    assert.equal(pickLocalized("Document tools", { "zh-CN": "文档工具" }, "en-GB", "admin.module.office"), "Document tools");

    // (c) missingMessages("zh-CN") records missing translations when translations is empty/undefined AND when only a fallback tag (en-US) matches.
    const emptyId = "admin.setting.widgets.empty.label";
    const fallbackOnlyId = "admin.setting.widgets.fallback.label";
    const translatedId = "admin.setting.widgets.translated.label";
    assert.equal(pickLocalized("Empty setting", undefined, "zh-CN", emptyId), "Empty setting");
    assert.equal(pickLocalized("Fallback setting", { "en-US": "Fallback setting (US)" }, "zh-CN", fallbackOnlyId), "Fallback setting (US)");
    assert.equal(pickLocalized("Translated setting", { "zh-CN": "已翻译设置" }, "zh-CN", translatedId), "已翻译设置");

    const missing = missingMessages("zh-CN").map((entry) => entry.id);
    assert.ok(missing.includes(emptyId), `expected ${emptyId} in missingMessages`);
    assert.ok(missing.includes(fallbackOnlyId), `expected ${fallbackOnlyId} in missingMessages`);
    assert.ok(!missing.includes(translatedId), `did not expect ${translatedId} in missingMessages`);

    // Once a matching zh-CN translation is provided, the entry is cleared from missingMessages.
    assert.equal(pickLocalized("Fallback setting", { "zh-CN": "回退设置", "en-US": "Fallback setting (US)" }, "zh-CN", fallbackOnlyId), "回退设置");
    assert.ok(!missingMessages("zh-CN").some((entry) => entry.id === fallbackOnlyId));
  } finally {
    setOrganizationTexts(undefined);
  }
});
