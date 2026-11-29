import { expect, test } from "@playwright/test";
import { interfaceLanguages } from "../platform/core/src/localization";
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
