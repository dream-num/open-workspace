import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { CellValueType, DateSystem, LocaleType, UniverInstanceType, type IWorkbookData } from "@univerjs/core";
import { ExchangeFormat, exportToBuffer, importBuffer } from "@univerjs-pro/exchange-node";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { LocalizationContext } from "@open-workspace/core/localization";
import type { Documents } from "@open-workspace/server-core/documents";
import { memoryOffice } from "./memory.ts";
import { documentLocales } from "./settings.ts";

/*
 * GAT-22: workbooks of the 1900 and of the 1904 date system keep it through XLSX, with their serials, number formats
 * and formulas, as Univer's converter writes and reads them (GLB-041); and a document's settings report the
 * workbook's own date system to every reader, fixed from its owner's context (GLB-035, GLB-036).
 */

/** Reads an OOXML member from its ZIP central directory. */
function zipPart(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = zip.readUInt32LE(end + 16);
  while (zip.readUInt32LE(offset) === 0x02014b50) {
    const length = zip.readUInt16LE(offset + 28);
    const compressed = zip.readUInt32LE(offset + 20);
    if (zip.toString("utf8", offset + 46, offset + 46 + length) === name) {
      const local = zip.readUInt32LE(offset + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + compressed);
      return (zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(body) : body).toString("utf8");
    }
    offset += 46 + length + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw new Error(`ZIP is missing ${name}`);
}

const workbook = (dateSystem: DateSystem): IWorkbookData => ({
  id: "book", name: "Book", appVersion: "", locale: LocaleType.EN_US, dateSystem, styles: { date: { n: { pattern: "yyyy-mm-dd" } } }, sheetOrder: ["sheet"],
  sheets: { sheet: { id: "sheet", name: "Sheet", rowCount: 10, columnCount: 5, cellData: { 0: {
    0: { v: 44562, t: CellValueType.NUMBER, s: "date" },
    1: { f: "=A1+1", v: 44563, t: CellValueType.NUMBER, s: "date" },
  } } } },
});

for (const [system, marker] of [[DateSystem.Date1900, /<workbookPr\/>|<workbookPr(?![^>]*date1904)[^>]*>/], [DateSystem.Date1904, /<workbookPr[^>]*date1904="(1|true)"/]] as const) {
  test(`a ${system} workbook keeps its date system, serials, formats and formulas through XLSX`, async () => {
    const bytes = await exportToBuffer(workbook(system), { type: UniverInstanceType.UNIVER_SHEET, format: ExchangeFormat.XLSX });
    assert.match(zipPart(bytes, "xl/workbook.xml"), marker);
    const back = await importBuffer(bytes, { type: UniverInstanceType.UNIVER_SHEET, fileName: "Book.xlsx" }) as IWorkbookData;
    // A missing date system is the 1900 one, as Univer reads it.
    assert.equal(back.dateSystem ?? DateSystem.Date1900, system);
    const sheet = Object.values(back.sheets)[0];
    const [date, formula] = [sheet.cellData![0][0]!, sheet.cellData![0][1]!];
    // The serial is the same number: nothing was moved into anyone's local time.
    assert.deepEqual([Number(date.v), Number(formula.v), formula.f], [44562, 44563, "=A1+1"]);
    const style = (id: unknown) => (typeof id === "string" ? back.styles[id] : id) as { n?: { pattern: string } } | undefined;
    assert.deepEqual([style(date.s)?.n?.pattern, style(formula.s)?.n?.pattern], ["yyyy-mm-dd", "yyyy-mm-dd"]);
  });
}

test("a document's settings name its own date system and its owner's context, the same for every reader", async () => {
  const file: WorkspaceFile = { id: "book", name: "Book", kind: "sheet", parentId: null, createdAt: 1, modifiedAt: 1 };
  const contexts: Record<string, Pick<LocalizationContext, "uiLocale" | "formatLocale" | "timeZone">> = {
    ada: { uiLocale: "ja-JP", formatLocale: "ja-JP", timeZone: "Asia/Tokyo" },
  };
  const documents = {
    entry: async () => ({ ...file, accessOwner: "ada" }),
    read: async () => ({ snapshot: workbook(DateSystem.Date1904), revision: 3 }),
    allowed: async (_caller: unknown, _id: string, action: string) => action !== "edit",
  } as unknown as Documents;
  const locales = documentLocales({
    repository: memoryOffice(), documents, snapshots: documents, now: () => 1000,
    localization: { resolve: async ({ user }) => ({ ...contexts[user!] }) as LocalizationContext, defaultLanguage: async () => ({}) as never },
  });
  const reader = (localization: Partial<LocalizationContext>) => ({ workspace: "default", user: "grace", context: { localization } as ExecutionContext });
  const first = await locales.read(reader({ uiLocale: "ar-SA", formatLocale: "ar-SA", timeZone: "Asia/Riyadh" }), file);
  assert.deepEqual([first.contentLanguage, first.calculationLocale, first.calculationTimeZone, first.dateSystem, first.origin], ["ja-JP", "ja-JP", "Asia/Tokyo", "1904", "owner"]);
  assert.deepEqual(await locales.read(reader({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "UTC" }), file), first);
  // Someone who may not edit the document may not change its settings.
  await assert.rejects(locales.update({ workspace: "default", actor: { id: "grace", name: "Grace", kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "r" }, file,
    { id: file.id, expectedVersion: 1, contentLanguage: "en-US" }), /needs edit access/);
});
