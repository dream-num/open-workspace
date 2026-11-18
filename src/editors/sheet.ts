import type { IWorkbookData } from "@univerjs/core";
import { UniverSheetsCorePreset } from "@univerjs/preset-sheets-core";
import enUS from "@univerjs/preset-sheets-core/locales/en-US";
import { createUniver, LocaleType } from "@univerjs/presets";
import "@univerjs/preset-sheets-core/lib/index.css";
import { templateById } from "../templates";
import type { MountEditor } from "./session";

export const mount: MountEditor = (container, file, data) => {
  const { univer, univerAPI } = createUniver({
    locale: LocaleType.EN_US,
    locales: { [LocaleType.EN_US]: enUS },
    presets: [UniverSheetsCorePreset({ container, header: true, toolbar: false, formulaBar: true })],
  });

  try {
    const workbook = univerAPI.createWorkbook({ ...data as IWorkbookData | undefined, id: file.id, name: file.name });
    const sheet = workbook.getActiveSheet();
    const rows = templateById(file.templateId)?.rows;
    if (!data && rows?.length) {
      sheet.getRange(0, 0, rows.length, rows[0].length).setValues(rows);
      sheet.getRange(0, 0, 1, rows[0].length).setBackground("#245746").setFontColor("#ffffff").setFontWeight("bold");
      for (let column = 0; column < rows[0].length; column++) sheet.setColumnWidth(column, 134);
    }

    return {
      api: univerAPI, save: () => workbook.save(), dispose: () => univer.dispose(),
      preview: () => sheet.getRange("A1:E6").getDisplayValues()
        .map((row) => row.map((value) => value.replace(/[\r\n\t]/g, " ").slice(0, 60)).join("\t")).join("\n"),
      zoom: (ratio) => workbook.getActiveSheet().zoom(ratio),
      numberFormat: (pattern) => workbook.getActiveRange()?.setNumberFormat(pattern) ?? false,
      alignment: (alignment) => workbook.getActiveRange()?.setHorizontalAlignment(alignment === "right" ? "normal" : alignment) ?? false,
      format: (key, value) => {
        const range = workbook.getActiveRange();
        if (!range) return false;
        const style = range.getCellStyleData();
        switch (key) {
          case "bold": return range.setFontWeight(style?.bl ? "normal" : "bold");
          case "italic": return range.setFontStyle(style?.it ? "normal" : "italic");
          case "underline": return range.setFontLine(style?.ul?.s ? "none" : "underline");
          case "font": return range.setFontFamily(value ?? "Arial");
          case "size": return range.setFontSize(Number(value));
          case "color": return range.setFontColor(value ?? "#202020");
        }
      },
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
