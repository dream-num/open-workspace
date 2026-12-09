import { expect, test } from "@playwright/test";
import { named, prepareStart, type Feature } from "../apps/cli/src/installer";
import { installerMessages } from "../apps/cli/src/installer-messages";
import { interfaceLanguages } from "../platform/core/src/localization";
import { featureMenuMessages } from "../scripts/feature-menu-messages";
import { choose, loadFeatures } from "../scripts/features.mjs";
import { firstTen, releaseLanguageReport } from "./support/release-languages";

test("GAT-03: shipped interface languages distinguish module fallback and bundled editor packs", async ({}, info) => {
  const report = await releaseLanguageReport();
  await info.attach("release-language-coverage", { body: JSON.stringify(report, null, 2), contentType: "application/json" });
  const languages = report.languages.map(row => row.locale);
  expect(languages).toEqual(interfaceLanguages.map(row => row.tag));
  expect(languages).toEqual(expect.arrayContaining([...firstTen]));
  expect(report.languages[0].modules.map(row => row.name)).toEqual(expect.arrayContaining(["workspace", "drive", "office", "chat", "calendar", "mail"]));
  expect(report.inline).toContain("office.menu");
  for (const row of report.languages) {
    expect(row.source).toBeGreaterThan(0);
    expect(row.sdk.absent).toHaveLength(row.sdk.total - row.sdk.installed);
    expect(row.sdk.total).toBeGreaterThan(0);
    expect(row.sdk.bundled).toBeLessThanOrEqual(row.sdk.installed);
    if (row.sdk.selected === row.locale) {
      expect(row.sdk.bundled, row.locale + " selected editor packs").toBe(row.sdk.installed);
      const missing = ["de-DE", "pt-BR", "ar-SA"].includes(row.locale) ? ["@univerjs-pro/docs-sdt-ui/locale"] : [];
      expect(row.sdk.absent).toEqual(missing);
    }
    for (const module of row.modules) expect(module.invalid, row.locale + " " + module.name).toEqual([]);
    if (row.declared === "complete") {
      expect(row.sdk.selected).toBe(row.locale);
      expect(row.fallback, row.locale + " declared complete").toBe(0);
    } else if (row.declared === "partial") {
      expect(row.source - row.fallback, row.locale + " declared partial").toBeGreaterThan(0);
    } else if (row.declared === "fallback") {
      expect(row.fallback, row.locale + " declared fallback").toBe(row.source);
    }
  }
  for (const locale of ["ar-SA", "fa-IR"]) expect(report.languages.find(row => row.locale === locale)?.direction).toBe("rtl");
});

test("GAT-03: the first ten message locales display every offered first-run installer choice", async ({}, info) => {
  const catalog: Feature[] = loadFeatures(process.cwd());
  const offered = catalog.filter(feature => !feature.planned);
  const core = offered.filter(feature => feature.core);
  const optional = offered.filter(feature => !feature.core);
  const coverage = [];
  for (const locale of [...firstTen, "it-IT"] as const) {
    const language = locale === "it-IT" ? "en-US" : locale;
    const words = installerMessages[language];
    const data = info.outputPath(locale);
    const lines: string[] = [], prompts: string[] = [];
    const answers = ["", "99", ""];
    const picked = await prepareStart({
      env: { LANG: "en_US.UTF-8", LC_MESSAGES: locale.replace("-", "_") + ".UTF-8" },
      defaultData: data, catalog, modules: [], interactive: true,
      io: {
        interactive: true, now: () => 0, say: line => lines.push(line),
        ask: async question => { prompts.push(question); return answers.shift() ?? ""; },
      },
    });
    const label = (feature: Feature, field: "name" | "description") => {
      const value = language === "en-US" ? feature[field] : feature.translations[language]?.[field] ?? "";
      expect(value.trim(), `${locale} ${feature.id}.${field}`).toBeTruthy();
      return value;
    };
    expect(prompts).toEqual([words.data(data), words.choose, words.choose]);
    expect(lines[0]).toBe(words.core(core.map(feature => label(feature, "name"))));
    expect(lines).toContain(words.invalid("99"));
    expect(picked.features).toEqual(offered.map(feature => feature.id).sort());
    expect(lines.at(-1)).toBe(words.installing(picked.features, data));
    expect(() => named(catalog, ["missing"], locale)).toThrow(words.unknown(["missing"], offered.map(feature => feature.id)));
    const planned = catalog.filter(feature => feature.planned).map(feature => feature.id);
    if (planned.length) expect(() => named(catalog, planned, locale)).toThrow(words.planned(planned));

    let screen = "";
    const input = {
      setRawMode() {}, pause() {}, resume() {}, off() {},
      on(_: string, handler: (key: string) => void) { queueMicrotask(() => handler("\r")); },
    };
    const selected = new Set(picked.features);
    const sourceChoice = await choose(catalog, selected, { stdin: input, stdout: {
      columns: 1200, write: (text: string) => { screen += text; },
    } }, locale);
    expect(sourceChoice).toEqual(selected);
    expect(screen).toContain(featureMenuMessages[language].title);
    expect(screen).toContain(featureMenuMessages[language].keys);
    for (const feature of core) expect(screen).toContain(label(feature, "name"));
    for (const [index, feature] of optional.entries()) {
      const name = label(feature, "name"), description = label(feature, "description");
      expect(lines[index + 1]).toContain(words.option(name, description));
      expect(screen.split("\n").some(line => line.includes(name) && line.includes(description))).toBe(true);
    }
    coverage.push({ locale, language, core: core.map(feature => ({ id: feature.id, name: label(feature, "name") })),
      optional: optional.map(feature => ({ id: feature.id, name: label(feature, "name"), description: label(feature, "description") })) });
  }
  await info.attach("release-installer-coverage", { body: JSON.stringify(coverage, null, 2), contentType: "application/json" });
});
