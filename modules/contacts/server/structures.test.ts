import assert from "node:assert/strict";
import { test } from "node:test";
import { checkedAddress, checkedName, nameFromParts, phoneOf } from "./structures.ts";

/* G7 (GLB-049, GAT-27): names, phone numbers and addresses kept as written, never split by one country's rules. */

test("a full name is kept whole, in any language, and never split into parts", () => {
  for (const full of ["李小龙", "José María García López", "Nguyễn Thị Minh Khai", "محمد بن سلمان", "Madonna"]) {
    const name = checkedName({ full });
    assert.deepEqual(name, { full }, `${full} keeps no guessed parts`);
  }
  assert.deepEqual(checkedName({ full: "  山田  太郎 ", phonetic: { full: "やまだ たろう" }, language: "ja-JP" }), { full: "山田 太郎", phonetic: { full: "やまだ たろう" }, language: "ja-JP" });
});

test("a name given only by its parts is written in its own order, without spaces where its script has none", () => {
  assert.equal(nameFromParts({ given: "小龙", family: "李", order: "familyFirst" }), "李小龙");
  assert.equal(nameFromParts({ given: "Ferenc", family: "Puskás", order: "familyFirst" }), "Puskás Ferenc");
  assert.equal(nameFromParts({ given: "Ada", family: "Lovelace" }), "Ada Lovelace");
  assert.equal(nameFromParts({ given: "민준", family: "김", order: "familyFirst" }), "김민준");
  assert.deepEqual(checkedName({ given: "Ada", family: "Lovelace", prefix: "Countess" }), { full: "Countess Ada Lovelace", given: "Ada", family: "Lovelace", prefix: "Countess" });
  assert.throws(() => checkedName({}), { code: "invalid_input" });
});

test("a phone number keeps what was typed, with E.164 beside it only where its country code was written", () => {
  assert.deepEqual(phoneOf("+86 138 0013 8000", "mobile"), { value: "+86 138 0013 8000", e164: "+8613800138000", kind: "mobile" });
  assert.deepEqual(phoneOf("+49 (30) 1234-5678"), { value: "+49 (30) 1234-5678", e164: "+493012345678" });
  assert.deepEqual(phoneOf("(030) 1234567"), { value: "(030) 1234567" }, "no country code is guessed");
  assert.deepEqual(phoneOf("+1 212 555 0100 ext. 12"), { value: "+1 212 555 0100 ext. 12", e164: "+12125550100" });
  assert.throws(() => phoneOf("----"), { code: "invalid_input" });
  assert.throws(() => phoneOf("call me"), { code: "invalid_input" });
});

test("an address names its country and keeps its lines and parts as that country has them", () => {
  assert.deepEqual(checkedAddress({ country: "jp", postalCode: "100-8994", region: "東京都", locality: "千代田区", lines: ["丸の内二丁目7番2号"], language: "ja-JP" }),
    { country: "JP", lines: ["丸の内二丁目7番2号"], postalCode: "100-8994", region: "東京都", locality: "千代田区", language: "ja-JP" });
  assert.deepEqual(checkedAddress({ country: "FR", lines: ["8 rue de la Paix"], postalCode: "75002", locality: "Paris", sortingCode: "CEDEX 02" }).sortingCode, "CEDEX 02");
  assert.deepEqual(checkedAddress({ country: "GB", formatted: "10 Downing Street\nLondon\nSW1A 2AA" }), { country: "GB", lines: [], formatted: "10 Downing Street\nLondon\nSW1A 2AA" });
  assert.throws(() => checkedAddress({ country: "Germany", lines: ["x"] }), { code: "invalid_input" });
  assert.throws(() => checkedAddress({ country: "DE" }), { code: "invalid_input" });
});
