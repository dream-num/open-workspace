import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FALLBACK_LANGUAGE, interfaceLanguages, localizationContextSchema } from "@open-workspace/core/localization";
import { deriveContext, directionOf, isTimeZone } from "./context.ts";
import { formatMoney, formatters } from "./format.ts";
import { acceptedLanguages, canonicalize, fallbackChain, negotiate } from "./negotiate.ts";

/* Choosing a language, working out a context, and showing values by it (GLB-007, GLB-008, GLB-021; GAT-04, GAT-10). */

const tags = interfaceLanguages.map(({ tag }) => tag);

test("the interface languages are canonical, and this runtime formats and directs each as the list says", () => {
  assert.equal(tags.length, 19);
  for (const { tag, direction } of interfaceLanguages) {
    assert.equal(canonicalize(tag), tag, tag);
    assert.deepEqual(Intl.DateTimeFormat.supportedLocalesOf(tag), [tag], `${tag} has format data here`);
    assert.equal(directionOf(tag), direction, tag);
  }
  assert.ok(tags.includes(FALLBACK_LANGUAGE));
});

test("a tag that is not well-formed, a well-formed one nobody supports and a known one are told apart (GAT-04)", () => {
  assert.equal(canonicalize("not a tag!"), undefined);
  assert.equal(canonicalize("EN-us"), "en-US");
  assert.equal(canonicalize("tlh-Piqd"), "tlh-Piqd");
  assert.equal(negotiate(["tlh-Piqd"], tags, "en-US").locale, "en-US");
  assert.match(negotiate(["tlh-Piqd"], tags, "en-US").fallbackReason!, /none of tlh-Piqd/);
});

test("negotiation keeps the script: Traditional Chinese never becomes Simplified (GAT-10)", () => {
  assert.deepEqual(negotiate(["zh-HK"], tags, "en-US"), { locale: "zh-HK" });
  assert.equal(negotiate(["zh-Hant-MO"], tags, "en-US").locale, "zh-TW");
  assert.equal(negotiate(["zh-Hans-SG"], tags, "en-US").locale, "zh-CN");
  assert.equal(negotiate(["zh"], ["en-US", "zh-TW"], "en-US").locale, "en-US");
  assert.equal(negotiate(["pt-PT"], tags, "en-US").locale, "pt-BR");
  assert.equal(negotiate(["xx-!!", "de-AT"], tags, "en-US").locale, "de-DE");
  assert.deepEqual(fallbackChain("zh-HK", tags, "en-US"), ["zh-HK", "zh-TW", "en-US"]);
  assert.deepEqual(fallbackChain("zh-CN", tags, "en-US"), ["zh-CN", "en-US"]);
  assert.deepEqual(fallbackChain("en-US", tags, "en-US"), ["en-US"]);
});

test("Accept-Language is read by weight, and what is refused is left out", () => {
  assert.deepEqual(acceptedLanguages("fr-CH, fr;q=0.9, en;q=0.8, de;q=0.7, *;q=0.5"), ["fr-CH", "fr", "en", "de"]);
  assert.deepEqual(acceptedLanguages("ja;q=0, ko"), ["ko"]);
  assert.deepEqual(acceptedLanguages(undefined), []);
});

test("a context keeps the four settings apart and works out the details from the format region (GAT-01)", () => {
  const { context, trace } = deriveContext({ uiLocale: "zh-CN", formatLocale: "de-DE", timeZone: "Asia/Tokyo" });
  assert.equal(context.uiLocale, "zh-CN");
  assert.equal(context.formatLocale, "de-DE");
  assert.equal(context.timeZone, "Asia/Tokyo");
  assert.equal(context.hourCycle, "h23");
  assert.equal(context.direction, "ltr");
  assert.equal(context.calendar, "gregory");
  assert.equal(context.numberingSystem, "latn");
  assert.ok(trace.every(({ source }) => source === "derived"));
  for (const key of (localizationContextSchema.required as string[])) assert.ok(key in context, key);

  const set = deriveContext({ uiLocale: "ar-SA", formatLocale: "ar-SA", timeZone: "Asia/Riyadh", numberingSystem: "latn", hourCycle: "h23" });
  assert.equal(set.context.direction, "rtl");
  assert.equal(set.context.numberingSystem, "latn");
  assert.equal(set.context.hourCycle, "h23");
  assert.ok(!set.trace.some(({ field }) => field === "numberingSystem" || field === "hourCycle"));

  const us = deriveContext({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "America/New_York" }).context;
  assert.equal(us.hourCycle, "h12");
});

test("what cannot be honoured is refused with the reason, not replaced by the server's own (GAT-04)", () => {
  const refused = (input: Parameters<typeof deriveContext>[0], pattern: RegExp) =>
    assert.throws(() => deriveContext(input), (error: unknown) => error instanceof WorkspaceError && error.code === "invalid_input" && pattern.test(error.message));
  refused({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "Mars/Olympus" }, /not a time zone/);
  refused({ uiLocale: "??", formatLocale: "en-US", timeZone: "UTC" }, /not a language tag/);
  refused({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "UTC", calendar: "martian" }, /calendar "martian"/);
  assert.equal(isTimeZone("Asia/Kolkata"), true);
  assert.equal(isTimeZone(""), false);
});

test("values are shown by the format region in the context's zone, whatever the runtime's own", () => {
  const instant = "2026-11-20T15:30:00.000Z";
  const tokyo = formatters(deriveContext({ uiLocale: "en-US", formatLocale: "de-DE", timeZone: "Asia/Tokyo" }).context);
  assert.equal(tokyo.day(instant), "2026-11-21");
  assert.equal(tokyo.dateTime(instant, { hour: "2-digit", minute: "2-digit" }), "00:30");
  assert.equal(tokyo.number(1234567.5), "1.234.567,5");
  const newYork = formatters(deriveContext({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "America/New_York" }).context);
  assert.equal(newYork.day(instant), "2026-11-20");
  assert.equal(newYork.number(1234567.5), "1,234,567.5");
  // Half-hour offsets and the day boundary.
  const kolkata = formatters(deriveContext({ uiLocale: "en-US", formatLocale: "en-IN", timeZone: "Asia/Kolkata" }).context);
  assert.equal(kolkata.day("2026-11-20T18:29:59Z"), "2026-11-20");
  assert.equal(kolkata.day("2026-11-20T18:30:00Z"), "2026-11-21");
  assert.equal(kolkata.number(1234567), "12,34,567");
});

test("messages fill their arguments and plurals in their own language, and plain text needs no formatter (GLB-019)", async () => {
  const { formatMessage, formatMessageParts, loadMessageRuntime } = await import("./messages.ts");
  assert.equal(formatMessage("en-US", "Move to trash"), "Move to trash");
  await loadMessageRuntime();
  const items = "{count, plural, one {# item moved} other {# items moved}}";
  assert.equal(formatMessage("en-US", items, { count: 1 }), "1 item moved");
  assert.equal(formatMessage("en-US", items, { count: 1200 }), "1,200 items moved");
  assert.equal(formatMessage("zh-CN", "{count, plural, other {已移动 # 项}}", { count: 3 }), "已移动 3 项");
  // Russian has four plural forms; 21 takes the form of 1.
  const files = "{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}";
  assert.deepEqual([1, 3, 5, 21].map((count) => formatMessage("ru-RU", files, { count })), ["1 файл", "3 файла", "5 файлов", "21 файл"]);
  // Markup in a message is text, so a translation cannot inject any.
  assert.equal(formatMessage("en-US", "<b>{name}</b>", { name: "x" }), "<b>x</b>");
  const resource = { name: "Edit" };
  assert.deepEqual(formatMessageParts("en-US", "Edit {resource}", { resource }), ["Edit ", resource]);
  assert.deepEqual(formatMessageParts("zh-CN", "对{resource}执行操作", { resource }), ["对", resource, "执行操作"]);
});

test("an Arabic plural uses the reader's number formats and time zone, including in a rich message (GAT-09)", async () => {
  const { formatMessage, formatMessageParts, loadMessageRuntime } = await import("./messages.ts");
  await loadMessageRuntime();
  const display = (formatLocale: string, timeZone: string) =>
    formatters(deriveContext({ uiLocale: "ar-EG", formatLocale, timeZone }).context).messages;
  const german = display("de-DE", "Asia/Tokyo");
  const english = display("en-US", "America/New_York");
  const plural = "{count, plural, few {few #} other {other #}}";
  assert.equal(formatMessage("ar-EG", plural, { count: 1003 }, german), "few 1.003");
  assert.equal(formatMessage("ar-EG", plural, { count: 1003 }, english), "few 1,003");
  const link = { id: "link" };
  assert.deepEqual(formatMessageParts("ar-EG", plural + " {link}", { count: 1003, link }, german), ["few 1.003 ", link]);
  const date = new Date("2026-06-10T23:30:00Z");
  for (const [region, zone, formats] of [["de-DE", "Asia/Tokyo", german], ["en-US", "America/New_York", english]] as const) {
    const expected = new Intl.DateTimeFormat(region, { year: "2-digit", month: "numeric", day: "numeric", timeZone: zone }).format(date);
    assert.equal(formatMessage("ar-EG", "{when, date, short}", { when: date }, formats), expected);
  }
});

test("a translation that lacks a message, adds one or changes its arguments is reported (GLB-021)", async () => {
  const { compareCatalogs } = await import("./messages.ts");
  const source = { "drive.copyOf": "Copy of {name}", "drive.moved": "{count, plural, one {# item moved} other {# items moved}}", "drive.trash": "Trash" };
  assert.deepEqual(await compareCatalogs(source, { "drive.copyOf": "{name} 的副本", "drive.moved": "{count, plural, other {已移动 # 项}}", "drive.trash": "回收站" }), []);
  assert.deepEqual(await compareCatalogs(source, { "drive.copyOf": "{title} 的副本", "drive.extra": "多余", "drive.trash": "回收站" }), [
    "drive.extra: not in the source catalog", "drive.copyOf: arguments differ (-name +title)", "drive.moved: missing",
  ]);
  // A language still in place reports nothing missing until it is finalized.
  assert.deepEqual(await compareCatalogs(source, {}, false), []);
  assert.match((await compareCatalogs(source, { "drive.copyOf": "{name 的副本" }, false))[0], /drive\.copyOf: does not parse/);
});

test("a translation may put a noun in either of its forms", async () => {
  const { compareCatalogs, nounParams } = await import("./messages.ts");
  assert.deepEqual(nounParams("Spreadsheet"), { noun: "Spreadsheet", lowerNoun: "spreadsheet" });
  assert.deepEqual(nounParams("PDF"), { noun: "PDF", lowerNoun: "PDF" });
  assert.deepEqual(await compareCatalogs({ "workspace.blankKind": "Blank {lowerNoun}" }, { "workspace.blankKind": "空白{noun}" }), []);
});

test("GLB-039: currency and precision stay independent of language and format region", () => {
  const display = formatters(deriveContext({ uiLocale: "zh-CN", formatLocale: "de-DE", timeZone: "Asia/Tokyo" }).context);
  for (const currency of ["USD", "CNY", "JPY", "KWD"]) {
    const expected = new Intl.NumberFormat("de-DE", { style: "currency", currency });
    assert.equal(formatMoney(display, -1234.567, currency.toLowerCase()), expected.format(-1234.567));
  }
  assert.equal(formatMoney(display, 0.000015, "USD", { maximumFractionDigits: 6 }), display.number(0.000015, { style: "currency", currency: "USD", maximumFractionDigits: 6 }));
  assert.equal(formatMoney(display, 1000, "legacy"), "1.000 legacy");
  assert.equal(formatMoney(display, 0, ""), "0");
});
