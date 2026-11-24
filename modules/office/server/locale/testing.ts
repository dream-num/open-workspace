import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentLocaleRecord, ExportRecord, OfficeRepository } from "./repository.ts";

/* What every store of the Office module keeps, run against each: memory here, both databases in platform/database. */

const settings = (file: string, change: Partial<DocumentLocaleRecord> = {}): DocumentLocaleRecord => ({
  workspace: "default", file, contentLanguage: "de-DE", calculationLocale: "de-DE", calculationTimeZone: "Europe/Berlin", origin: "owner", version: 1,
  createdAt: 100, createdBy: "ada", updatedAt: 100, updatedBy: "ada", ...change,
});
const exported = (id: string, change: Partial<ExportRecord> = {}): ExportRecord => ({
  workspace: "default", id, task: id, source: "book", kind: "sheet", format: "xlsx", revision: 3, file: null,
  uiLocale: "zh-CN", formatLocale: "de-DE", timeZone: "Asia/Tokyo", contentLanguage: "de-DE", calculationLocale: "de-DE", calculationTimeZone: "Europe/Berlin",
  dateSystem: "1904", template: null, converter: { name: "@univerjs-pro/exchange-node", version: "1.6.0" }, fonts: { provider: "none", sets: [] },
  exportedBy: { id: "ada", name: "Ada" }, askedAt: "2026-11-24T08:00:00.000Z", ...change,
});

export function officeRepositoryContract(name: string, make: () => OfficeRepository | Promise<OfficeRepository>) {
  test(`${name}: a document's locale is fixed once, by whoever comes first, and changes only from the version read`, async () => {
    const store = await make();
    assert.equal(await store.locale("default", "book"), undefined);
    const imported = { choices: { encoding: "utf-8", delimiter: ";", quote: "\"", decimalSeparator: ",", thousandsSeparator: ".", dateOrder: "DMY", leadingZeros: "text", header: true },
      sources: { dateOrder: "given" }, columns: [], rowCount: 2, formatLocale: "de-DE", importedAt: 100, importedBy: "ada" } as const;
    assert.deepEqual(await store.fixLocale(settings("book", { imported: structuredClone(imported) as never })), settings("book", { imported: structuredClone(imported) as never }));
    // A second reader with another context finds the first one's settings.
    assert.equal((await store.fixLocale(settings("book", { contentLanguage: "ja-JP", origin: "caller" }))).contentLanguage, "de-DE");
    assert.equal(await store.updateLocale(settings("book", { contentLanguage: "fr-FR", version: 2 }), 2), false);
    assert.equal(await store.updateLocale(settings("book", { contentLanguage: "fr-FR", version: 2, updatedBy: "grace", updatedAt: 200 }), 1), true);
    const kept = await store.locale("default", "book");
    assert.deepEqual([kept?.contentLanguage, kept?.version, kept?.updatedBy, kept?.imported?.choices.dateOrder], ["fr-FR", 2, "grace", "DMY"]);
    assert.equal(await store.locale("other", "book"), undefined);
  });

  test(`${name}: an export's context is kept once per task and found by the file it made`, async () => {
    const store = await make();
    assert.deepEqual(await store.fixExport(exported("task-1")), exported("task-1"));
    // A retried task reads what its first run fixed.
    assert.equal((await store.fixExport(exported("task-1", { revision: 9, uiLocale: "en-US" }))).revision, 3);
    assert.equal(await store.exportOf("default", "made"), undefined);
    await store.exported("default", "task-1", "made");
    assert.deepEqual(await store.exportOf("default", "made"), exported("task-1", { file: "made" }));
    assert.deepEqual(await store.export("default", "task-1"), exported("task-1", { file: "made" }));
    assert.equal(await store.export("other", "task-1"), undefined);
  });
}
