import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { cssFamilies, fontFaceRules, fontInventory, fontStack, parseFontManifest, scriptOf, scriptOrder, scriptsIn, systemFonts, withFallbacks } from "./fonts.ts";

/*
 * A deployment's fonts (G5; GLB-043, GLB-046): how they are declared, which a reader's text is drawn with, and that
 * nothing is fetched from another origin. The manifest here is a stand-in: its families are made up and it names
 * files that do not exist, which is all these functions need. The real sets are the deployment's to add.
 */

const standIn = {
  version: 1,
  sets: [
    { family: "Stand-in Sans SC", scripts: ["Hans"], version: "1.000", license: "OFL-1.1", source: "stand-in@1.0.0", faces: [{ src: "sc/regular.woff2", format: "woff2", weight: "100 900", unicodeRange: "U+4E00-9FFF, U+3000-303F" }] },
    { family: "Stand-in Sans TC", scripts: ["Hant"], version: "1.000", license: "OFL-1.1", faces: [{ src: "tc/regular.woff2", format: "woff2" }] },
    { family: "Stand-in Sans JP", scripts: ["Jpan"], version: "2.001", license: "OFL-1.1", faces: [{ src: "jp/regular.woff2", format: "woff2" }, { src: "jp/bold.woff2", format: "woff2", weight: "700" }] },
    { family: "Stand-in Sans KR", scripts: ["Kore"], version: "1.000", license: "OFL-1.1", faces: [{ src: "kr/regular.woff2", format: "woff2" }] },
    { family: "Stand-in Naskh", scripts: ["Arab"], role: "serif", version: "1.000", license: "OFL-1.1", faces: [{ src: "/fonts/arabic/naskh.woff2", format: "woff2" }] },
    { family: "Stand-in Kufi", scripts: ["Arab"], version: "1.000", license: "OFL-1.1", faces: [{ src: "arabic/kufi.woff2", format: "woff2", style: "normal" }] },
    { family: "Stand-in Mono SC", scripts: ["Hans"], role: "mono", version: "1.000", license: "OFL-1.1", faces: [{ src: "sc/mono.woff2", format: "woff2" }] },
  ],
};

test("GLB-043: a manifest declares each set's family, scripts, version, license and files", () => {
  const manifest = parseFontManifest(standIn);
  assert.equal(manifest.sets.length, 7);
  assert.deepEqual(manifest.sets[0], { family: "Stand-in Sans SC", scripts: ["Hans"], role: "sans", version: "1.000", license: "OFL-1.1", source: "stand-in@1.0.0", faces: [{ src: "sc/regular.woff2", format: "woff2", weight: "100 900", unicodeRange: "U+4E00-9FFF, U+3000-303F" }] });
  // What the dependency inventory and an export's record take: the font, its version and its license.
  assert.deepEqual(fontInventory(manifest)[2], { family: "Stand-in Sans JP", scripts: ["Jpan"], version: "2.001", license: "OFL-1.1" });
  assert.deepEqual(parseFontManifest({ version: 1, sets: [] }), { version: 1, sets: [] });
});

test("GLB-043: a font on another origin, a path out of its directory and a set without a license are refused", () => {
  const withFace = (face: object) => ({ version: 1, sets: [{ ...standIn.sets[0], faces: [face] }] });
  const withSet = (change: object) => ({ version: 1, sets: [{ ...standIn.sets[0], ...change }] });
  const refused = (value: unknown, where: RegExp) => assert.throws(() => parseFontManifest(value), (error) => isWorkspaceError(error) && error.code === "invalid_input" && where.test(error.message), JSON.stringify(value));
  // Nothing comes from a public font service, by any spelling of an address.
  for (const src of ["https://fonts.gstatic.com/s/noto.woff2", "//fonts.gstatic.com/s/noto.woff2", "http://cdn.example/a.woff2", "data:font/woff2;base64,AAAA", "../outside.woff2", "a/../../b.woff2", "a b.woff2", "a\").woff2", "/", ""]) {
    refused(withFace({ src, format: "woff2" }), /faces\[0\]\.src/);
  }
  refused(withFace({ src: "a.woff2", format: "eot" }), /format/);
  refused(withFace({ src: "a.woff2", format: "woff2", weight: "bold" }), /weight/);
  refused(withFace({ src: "a.woff2", format: "woff2", style: "oblique" }), /style/);
  refused(withFace({ src: "a.woff2", format: "woff2", unicodeRange: "U+4E00-9FFF; } body { display: none" }), /unicodeRange/);
  refused(withSet({ license: "" }), /license/);
  refused(withSet({ license: undefined }), /license/);
  refused(withSet({ version: undefined }), /version/);
  refused(withSet({ family: "Evil\"; } * { color: red" }), /family/);
  refused(withSet({ scripts: [] }), /scripts/);
  refused(withSet({ scripts: ["chinese"] }), /scripts/);
  refused(withSet({ role: "display" }), /role/);
  refused(withSet({ faces: [] }), /faces/);
  refused({ version: 2, sets: [] }, /version/);
  refused({ version: 1 }, /sets/);
  refused(null, /the top/);
});

test("GLB-043: the scripts a reader needs come from their languages and from the text itself", () => {
  assert.deepEqual(["en-US", "zh-CN", "zh-TW", "zh-HK", "ja-JP", "ko-KR", "ar-SA", "fa-IR", "ru-RU"].map(scriptOf), ["Latn", "Hans", "Hant", "Hant", "Jpan", "Kore", "Arab", "Arab", "Cyrl"]);
  assert.equal(scriptOf("not a tag"), undefined);
  assert.deepEqual(scriptsIn("Quarterly report 2026.xlsx"), []);
  assert.deepEqual(scriptsIn("Résumé"), []);
  assert.deepEqual(scriptsIn("季度报告"), ["Hani"]);
  assert.deepEqual(scriptsIn("東京都庁の地図"), ["Jpan", "Hani"]);
  assert.deepEqual(scriptsIn("분기 보고서"), ["Kore"]);
  assert.deepEqual(scriptsIn("تقرير 2026 final 報告"), ["Arab", "Hani"]);

  // Han characters are drawn in the shapes of the reader's own language first, and the others still follow.
  assert.deepEqual(scriptOrder(["zh-CN"]), ["Hans", "Hant", "Jpan", "Kore"]);
  assert.deepEqual(scriptOrder(["ja-JP"]), ["Jpan", "Hans", "Hant", "Kore"]);
  assert.deepEqual(scriptOrder(["ko-KR", "ja-JP"]), ["Kore", "Jpan", "Hans", "Hant"]);
  assert.deepEqual(scriptOrder(["zh-HK"]), ["Hant", "Hans", "Jpan", "Kore"]);
  // An English reader needs no script until a text shows one.
  assert.deepEqual(scriptOrder(["en-US"]), []);
  assert.deepEqual(scriptOrder(["en-US"], ["Hani"]), ["Hans", "Hant", "Jpan", "Kore"]);
  assert.deepEqual(scriptOrder(["en-US", "ja-JP"], ["Hani", "Arab"]), ["Jpan", "Arab", "Hans", "Hant", "Kore"]);
  assert.deepEqual(scriptOrder(["ar-SA"]), ["Arab"]);
});

test("GLB-043: a script is drawn with the deployment's fonts first and the system's behind them", () => {
  const manifest = parseFontManifest(standIn);
  const japanese = fontStack(scriptOrder(["ja-JP"]), manifest);
  assert.deepEqual(japanese.slice(0, 2), ["Stand-in Sans JP", "Hiragino Sans"]);
  assert.ok(japanese.indexOf("Stand-in Sans JP") < japanese.indexOf("Stand-in Sans SC"));
  assert.ok(japanese.indexOf("Noto Sans JP") < japanese.indexOf("Stand-in Sans SC"));
  const chinese = fontStack(scriptOrder(["zh-CN"]), manifest);
  assert.deepEqual(chinese.slice(0, 2), ["Stand-in Sans SC", "PingFang SC"]);
  assert.ok(chinese.indexOf("Stand-in Sans SC") < chinese.indexOf("Stand-in Sans JP"));
  // A set for code is not used for prose, and comes first where code is shown.
  assert.ok(!chinese.includes("Stand-in Mono SC"));
  assert.deepEqual(fontStack(["Hans"], manifest, "mono").slice(0, 2), ["Stand-in Mono SC", "Stand-in Sans SC"]);
  // The role asked for comes first; the other is still better than a missing glyph.
  assert.deepEqual(fontStack(["Arab"], manifest).slice(0, 3), ["Stand-in Kufi", "Stand-in Naskh", "Geeza Pro"]);
  assert.deepEqual(fontStack(["Arab"], manifest, "serif").slice(0, 2), ["Stand-in Naskh", "Stand-in Kufi"]);
  // A deployment that ships nothing still names the system's fonts, in the reader's order.
  assert.deepEqual(fontStack(scriptOrder(["ko-KR"])), [...systemFonts.Kore, ...systemFonts.Hans, ...systemFonts.Hant, ...systemFonts.Jpan]);
  assert.deepEqual(fontStack([], manifest), []);
});

test("GLB-043: the families go into a stack before its generic ones, and each file is fetched from beside the manifest", () => {
  const manifest = parseFontManifest(standIn);
  const pack = "\"Google Sans Variable\", \"Roboto Variable\", system-ui, sans-serif";
  assert.equal(withFallbacks(pack, ["Stand-in Sans JP", "Hiragino Sans"]), "\"Google Sans Variable\", \"Roboto Variable\", \"Stand-in Sans JP\", \"Hiragino Sans\", system-ui, sans-serif");
  assert.equal(withFallbacks("ui-monospace, \"SF Mono\", Menlo, monospace", ["Stand-in Mono SC"]), "\"Stand-in Mono SC\", ui-monospace, \"SF Mono\", Menlo, monospace");
  assert.equal(withFallbacks("Arial", ["Meiryo"]), "Arial, \"Meiryo\"");
  // A family the stack already names is not named twice, and applying the same families again changes nothing.
  assert.equal(withFallbacks(pack, ["Roboto Variable"]), pack);
  const once = withFallbacks(pack, ["Meiryo"]);
  assert.equal(withFallbacks(once, ["Meiryo"]), once);
  assert.equal(cssFamilies(["Stand-in Sans JP", "sans-serif"]), "\"Stand-in Sans JP\", sans-serif");

  const rules = fontFaceRules(manifest, "/fonts");
  assert.equal(rules.match(/@font-face/g)?.length, 8);
  assert.ok(rules.includes("@font-face {\n font-family: \"Stand-in Sans SC\";\n src: url(\"/fonts/sc/regular.woff2\") format(\"woff2\");\n font-weight: 100 900;\n font-style: normal;\n font-display: swap;\n unicode-range: U+4E00-9FFF, U+3000-303F;\n}"));
  assert.ok(rules.includes("src: url(\"/fonts/arabic/naskh.woff2\")"));
  assert.ok(rules.includes("font-weight: 700;"));
  // No rule names another origin, whatever the manifest said.
  assert.ok(!/url\("(?!\/fonts\/)/.test(rules));
  assert.equal(fontFaceRules(manifest, "https://files.example/fonts/", ["Kore"]), "@font-face {\n font-family: \"Stand-in Sans KR\";\n src: url(\"https://files.example/fonts/kr/regular.woff2\") format(\"woff2\");\n font-weight: 400;\n font-style: normal;\n font-display: swap;\n}");
  assert.equal(fontFaceRules(manifest, "/fonts", ["Cyrl"]), "");
});
