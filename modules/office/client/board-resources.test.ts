import assert from "node:assert/strict";
import { test } from "node:test";
import { loadLocale, registerMessages } from "@open-workspace/client-core/i18n";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { boardResourceRegistrations } from "./board-resources.ts";

test("boardResourceRegistrations builds localized offline SVG starter resources", async () => {
  registerMessages("office", {
    "en-US": async () => ({ default: english }),
    "zh-CN": async () => ({ default: chinese }),
  });
  await loadLocale("en-US");
  await loadLocale("zh-CN");

  const [enReg] = boardResourceRegistrations("en-US");
  const [zhReg] = boardResourceRegistrations("zh-CN");

  assert.equal(enReg.input.registryId, "open-workspace-board");
  assert.equal(enReg.options?.trusted, true);
  assert.equal(enReg.input.groups?.length, 2);
  assert.equal(enReg.input.groups?.[0].label, "Architecture");
  assert.equal(zhReg.input.groups?.[0].label, "架构组件");
  assert.ok(enReg.input.resources.length >= 10);

  for (const resource of enReg.input.resources) {
    assert.equal(resource.payload.type, "image");
    assert.equal(resource.payload.source.type, "svgText");
    assert.match(resource.payload.source.value, /^<svg\b.*<\/svg>$/);
    assert.equal(resource.payload.storagePolicy, "reference");
    assert.equal(resource.payload.colorEditable, true);
  }
  assert.equal(enReg.input.resources[0].name, "Cloud");
  assert.equal(zhReg.input.resources[0].name, "云服务");
});
