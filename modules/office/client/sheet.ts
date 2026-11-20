import { HorizontalAlign, mergeLocales, VerticalAlign, WrapStrategy, type IWorkbookData } from "@univerjs/core";
import { ExchangeFormat } from "@univerjs-pro/exchange-client";
import { createUniver } from "@univerjs/presets";
import { localTemplate, templateStyles } from "./templates";
import { commandBridge, packLanguage, univerLocale, watermarkControl } from "./commands";
import { googleTheme } from "./theme";
import type { EditorSession, MountEditor } from "./session";
import { phoneFor, pluginsForPhone, presetsForPhone } from "./phone";
import { sheetLocales, sheetPlugins, sheetPresets } from "./sheet.plugins";

export { menus, toolbar } from "./sheet.menus";

type Workbook = ReturnType<ReturnType<typeof createUniver>["univerAPI"]["createWorkbook"]>;

export interface SheetSession extends EditorSession {
  workbook: Workbook;
}

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const mount: MountEditor<SheetSession> = async (container, file, data, { locale, formFactor }) => {
  const type = univerLocale(locale);
  const packs = await sheetLocales[packLanguage(locale)]();
  const phone = await phoneFor(formFactor, () => import("./phone.sheet"));
  const { univer, univerAPI } = createUniver({
    theme: googleTheme,
    locale: type,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
    presets: phone ? presetsForPhone(phone, sheetPresets(container)) : sheetPresets(container),
    plugins: phone ? pluginsForPhone(phone, sheetPlugins) : sheetPlugins,
  });

  try {
    const workbook = univerAPI.createWorkbook({ ...data as IWorkbookData | undefined, id: file.id, name: file.name });
    const sheet = workbook.getActiveSheet();
    const template = localTemplate(file.templateId, locale);
    const rows = template?.rows;
    if (!data && template && rows?.length) {
      sheet.getRange(0, 0, rows.length, rows[0].length).setValues(rows);
      sheet.getRange(0, 0, 1, rows[0].length).setBackground(templateStyles[template.style].accent).setFontColor("#ffffff").setFontWeight("bold");
      for (let column = 0; column < rows[0].length; column++) sheet.setColumnWidth(column, 134);
    }

    return {
      api: univerAPI, workbook, commands: commandBridge(univer),
      save: () => workbook.save(), dispose: () => univer.dispose(),
      exchange: {
        imports: ["xlsx", "xls", "csv", "tsv"],
        importFile: (source) => univerAPI.importSheetToSnapshotAsync(source),
        exports: { xlsx: () => univerAPI.exportSheetBySnapshotAsync(workbook.save(), ExchangeFormat.XLSX) },
      },
      // The first rows and columns, within the sheet's own size: an imported sheet can be smaller than the preview.
      preview: () => sheet.getRange(0, 0, Math.min(6, sheet.getMaxRows()), Math.min(5, sheet.getMaxColumns())).getDisplayValues()
        .map((row) => row.map((value) => value.replace(/[\r\n\t]/g, " ").slice(0, 60)).join("\t")).join("\n"),
      zoom: (ratio) => workbook.getActiveSheet().zoom(ratio),
      watermark: watermarkControl(univerAPI),
      // Like Google Sheets, the toolbar reflects the active cell rather than scanning the whole selection.
      selectionFormat: () => {
        const style = workbook.getActiveRange()?.getCellStyleData();
        return {
          bold: Boolean(style?.bl), italic: Boolean(style?.it),
          underline: Boolean(style?.ul?.s), strikethrough: Boolean(style?.st?.s),
          font: style?.ff ?? undefined, size: style?.fs ?? undefined,
          align: style?.ht === HorizontalAlign.CENTER ? "center" : style?.ht === HorizontalAlign.RIGHT ? "right"
            : style?.ht === HorizontalAlign.LEFT ? "left" : undefined,
          valign: style?.vt === VerticalAlign.TOP ? "top" : style?.vt === VerticalAlign.MIDDLE ? "middle"
            : style?.vt === VerticalAlign.BOTTOM ? "bottom" : undefined,
          wrap: style?.tb === WrapStrategy.WRAP,
        };
      },
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
