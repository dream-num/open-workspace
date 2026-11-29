import type { Locale } from "@open-workspace/client-core/i18n";

/** The same public product mount used by the editor frame, in a private client that can request an unlisted language. */
async function openSheet(locale: Locale) {
  const { mount } = await import("../../../modules/office/client/sheet.ts");
  const file = { id: "private-language-sheet", name: "Private language check", kind: "sheet" as const, parentId: null, createdAt: 0, modifiedAt: 0 };
  const session = await mount(document.querySelector("main")!, file, undefined, { locale, formFactor: "desktop" });
  const texts = session.api.getLocales()?.["sheets-ui"] as { toolbar?: { bold?: string } } | undefined;
  return { locale: session.api.getCurrentLocale(), bold: texts?.toolbar?.bold,
    sheet: session.workbook.getActiveSheet().getSheetName() };
}

async function openDoc(locale: Locale) {
  const { mount } = await import("../../../modules/office/client/doc.ts");
  const file = { id: "private-language-document", name: "Private document", kind: "doc" as const, parentId: null, createdAt: 0, modifiedAt: 0 };
  const session = await mount(document.querySelector("main")!, file, undefined, { locale, formFactor: "desktop" });
  const texts = session.api.getLocales();
  const doc = texts?.["docs-ui"] as { toolbar?: { bold?: string } } | undefined;
  const fields = texts?.["docs-sdt-ui"] as { ribbon?: { contentControl?: string } } | undefined;
  return { locale: session.api.getCurrentLocale(), bold: doc?.toolbar?.bold, field: fields?.ribbon?.contentControl };
}

Object.assign(window, { openSheet, openDoc });
