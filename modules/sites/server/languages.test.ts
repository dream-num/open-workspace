import assert from "node:assert/strict";
import { test } from "node:test";
import { directionOfTag, type SiteFile, type SiteLanguages } from "@open-workspace/sites-contracts";
import { checkedLanguages } from "./drafts.ts";
import { visitorLanguage, withLanguage } from "./languages.ts";
import { fileIn } from "./origin.ts";

/*
 * A Site's languages and its visitors' (G8, GLB-053): a visitor gets one of the Site's languages, by their choice, their
 * settings, their browser or the Site's default, in that order, and never one the Site lacks; the author's plays no part.
 */

const site: SiteLanguages = { supported: ["en-US", "fr-FR", "ar-SA", "zh-TW"], default: "en-US", routing: "prefix" };

test("a visitor's language is negotiated within the Site's, by their choice, then their settings, then their browser", () => {
  const shown = (asks: Parameters<typeof visitorLanguage>[1]) => { const found = visitorLanguage(site, asks)!; return [found.tag, found.direction, found.source]; };
  assert.deepEqual(shown({ chosen: "ar", settings: "fr-FR", accept: "en" }), ["ar-SA", "rtl", "chosen"]);
  assert.deepEqual(shown({ settings: "fr-CA", accept: "ar" }), ["fr-FR", "ltr", "settings"]);
  // A language the Site lacks is passed over, never answered with another script of it: Simplified Chinese is not Traditional.
  assert.deepEqual(shown({ settings: "zh-CN", accept: "de-DE;q=0.9, ar-EG;q=0.8" }), ["ar-SA", "rtl", "browser"]);
  assert.deepEqual(shown({ chosen: "ja-JP", settings: "zh-CN" }), ["en-US", "ltr", "default"]);
  assert.deepEqual(shown({}), ["en-US", "ltr", "default"]);
  assert.equal(visitorLanguage(undefined, { chosen: "fr-FR" }), undefined, "a Site that declares no languages is left as its pages say");
  assert.deepEqual(visitorLanguage(site, {})!.supported.map((entry) => entry.direction), ["ltr", "ltr", "rtl", "ltr"]);
  assert.deepEqual(["he-IL", "fa", "ur-PK", "az-Arab", "uz-Latn", "en"].map(directionOfTag), ["rtl", "rtl", "rtl", "rtl", "ltr", "ltr"]);
});

test("a page in a language is found under its folder, else the default's; a page is marked with the language unless it says its own", () => {
  const file = (path: string): SiteFile => ({ path, size: 1, type: "text/html", hash: path });
  const files = [file("index.html"), file("about.html"), file("fr-FR/index.html")];
  assert.equal(fileIn(files, "", site, "fr-FR")?.path, "fr-FR/index.html");
  assert.equal(fileIn(files, "about", site, "fr-FR")?.path, "about.html");
  assert.equal(fileIn(files, "", site, "en-US")?.path, "index.html");
  assert.equal(fileIn(files, "", { ...site, routing: "single" }, "fr-FR")?.path, "index.html");
  assert.equal(withLanguage("<!doctype html><html><body>x</body></html>", "ar-SA", "rtl"), "<!doctype html><html lang=\"ar-SA\" dir=\"rtl\"><body>x</body></html>");
  assert.equal(withLanguage("<html lang=\"fr\" class=\"a\"><body>x</body></html>", "ar-SA", "rtl"), "<html lang=\"fr\" class=\"a\" dir=\"rtl\"><body>x</body></html>");
  assert.equal(withLanguage("<p>x</p>", "en-US", "ltr"), "<html lang=\"en-US\" dir=\"ltr\"><p>x</p></html>");
});

test("a Site's languages are checked when they are declared: canonical tags, the default among them, a known routing", () => {
  assert.deepEqual(checkedLanguages({ supported: ["en-us", "AR-sa"], default: "ar-SA", routing: "single" }), { supported: ["en-US", "ar-SA"], default: "ar-SA", routing: "single" });
  assert.deepEqual(checkedLanguages({ supported: ["en-US"], default: "en-US" }), { supported: ["en-US"], default: "en-US", routing: "prefix" });
  for (const [wrong, pattern] of [
    [{ supported: [], default: "en-US" }, /1 to 20/], [{ supported: ["en-US", "en-us"], default: "en-US" }, /twice/], [{ supported: ["not a tag"], default: "en-US" }, /not a language tag/],
    [{ supported: ["en-US"], default: "fr-FR" }, /default language/], [{ supported: ["en-US"], default: "en-US", routing: "cookie" }, /Routing/], [null, /list of supported/],
  ] as const) assert.throws(() => checkedLanguages(wrong), pattern);
});
