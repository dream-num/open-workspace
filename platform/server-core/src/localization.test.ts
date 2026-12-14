import assert from "node:assert/strict";
import { test } from "node:test";
import { moduleMessages, productLocalization } from "./localization.ts";

test("GLB-020: module messages follow each caller, preserving the region on fallback", async () => {
  const messages = moduleMessages({ count: "Items {n, number}", other: "Other {n, number}" }, { "zh-CN": { count: "共 {n, number} 项" } });
  const forReader = (uiLocale: string) => messages({ localization: { ...productLocalization, uiLocale, formatLocale: "de-DE" } });
  const [simplified, traditional] = await Promise.all([forReader("zh-CN"), forReader("zh-TW")]);
  assert.equal(simplified("count", { n: 1234 }), "共 1.234 项");
  assert.equal(traditional("count", { n: 1234 }), "Items 1.234");
  assert.equal(simplified("other", { n: 1234 }), "Other 1.234");
});
