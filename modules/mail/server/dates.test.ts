import assert from "node:assert/strict";
import { test } from "node:test";
import { languagesOf, sentDateOf, sentDateOfJmap } from "./dates.ts";

/* A message's own date and language as it declares them (G7, GLB-049): the instant and the sender's offset apart. */

test("a Date header gives its instant and the offset its sender's clock had", () => {
  assert.deepEqual(sentDateOf("Thu, 3 Dec 2026 09:00:00 +0800"), { at: Date.parse("2026-12-03T01:00:00Z"), offset: "+08:00" });
  assert.deepEqual(sentDateOf("Wed, 2 Dec 2026 20:00:00 -0500 (EST)"), { at: Date.parse("2026-12-03T01:00:00Z"), offset: "-05:00" });
  assert.deepEqual(sentDateOf("3 Dec 2026 01:00:00 GMT"), { at: Date.parse("2026-12-03T01:00:00Z"), offset: "+00:00" });
  assert.deepEqual(sentDateOf("Thu, 3 Dec 2026 05:45:00 +0545"), { at: Date.parse("2026-12-03T00:00:00Z"), offset: "+05:45" });
  assert.deepEqual(sentDateOf("Thu, 3 Dec 2026 01:00:00 -0000"), { at: Date.parse("2026-12-03T01:00:00Z") }, "-0000 says the offset is not known");
  assert.equal(sentDateOf("not a date"), undefined);
  assert.equal(sentDateOf(undefined), undefined);
});

test("a JMAP date keeps the offset it came with", () => {
  assert.deepEqual(sentDateOfJmap("2026-12-03T09:00:00+08:00"), { at: Date.parse("2026-12-03T01:00:00Z"), offset: "+08:00" });
  assert.deepEqual(sentDateOfJmap("2026-12-03T01:00:00Z"), { at: Date.parse("2026-12-03T01:00:00Z"), offset: "+00:00" });
  assert.equal(sentDateOfJmap(null), undefined);
});

test("Content-Language gives the languages declared, and nothing is guessed", () => {
  assert.deepEqual(languagesOf("zh-CN"), ["zh-CN"]);
  assert.deepEqual(languagesOf("de, en (English)"), ["de", "en"]);
  assert.equal(languagesOf(""), undefined);
  assert.equal(languagesOf("<script>"), undefined);
});
