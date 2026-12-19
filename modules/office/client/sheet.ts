import { HorizontalAlign, IUniverInstanceService, mergeLocales, VerticalAlign, WrapStrategy, type Injector, type IWorkbookData, type Workbook as WorkbookModel } from "@univerjs/core";
import { ExchangeFormat } from "@univerjs-pro/exchange-client";
import { createUniver } from "@univerjs/presets";
import { dressComments } from "./comment-look";
import { localTemplate, templateStyles } from "./templates";
import { commandBridge, packLanguage, univerLocale, watermarkControl } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { editorLocale, markContentLanguage } from "./locale";
import { editorTheme, syncEditorTheme } from "./theme";
import type { EditorSession, MountEditor } from "./session";
import { capability, providerId } from "@open-workspace/client-core/surface";
import { IDrawingManagerService } from "@univerjs/drawing";
import { focusMentionShape, shapeTexts } from "./mention-shapes";
import { phoneFor, pluginsForPhone, presetsForPhone } from "./phone";
import { sheetLocales, sheetPlugins, sheetPresets } from "./sheet.plugins";
import { resolveLicense } from "./license";
import { parseSheetRangeTarget } from "./link-target";
import { rebindSnapshotUnitId } from "./snapshot-unit";
import { holdsMention } from "./mention-text";
import { translateText } from "@open-workspace/client-core/i18n";
import { IMessageService } from "@univerjs/ui";
import { MessageType } from "@univerjs/design";

export { menus, toolbar } from "./sheet.menus";

type Workbook = ReturnType<ReturnType<typeof createUniver>["univerAPI"]["createWorkbook"]>;

function scrollToCell(sheet: ReturnType<Workbook["getActiveSheet"]>, row: number, column: number) {
  try {
    sheet.scrollToCell(row, column, 0);
  } catch {
    // The selection can already be active while the scroll controller is still mounting.
  }
}

export interface SheetSession extends EditorSession {
  workbook: Workbook;
  injector: Injector;
}

/** On a phone the SDK's mobile interface draws the controls (phone.ts). */
export const phone = true;

export const mount: MountEditor<SheetSession> = async (container, file, data, options) => {
  const { locale, formFactor } = options;
  const placed = editorLocale(locale);
  const resolvedLicense = resolveLicense(Boolean(options.collaboration));
  // The content's language is the document's own, set on it, not the reader's (GLB-035).
  if (options.collaboration && !options.presentation) markContentLanguage(container, file.id);
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const joined = together && await together.collaborationPlugins("sheet", container, true, file.protected, file.id, options.view, options.presentation, file.capabilities);
  const type = univerLocale(locale);
  const packs = await sheetLocales[packLanguage(locale)]();
  const phone = await phoneFor(formFactor, () => import("./phone.sheet"));
  const [resolvedLocale, editorLicense] = await Promise.all([placed, resolvedLicense]);
  const presets = sheetPresets(container, Boolean(together), editorLicense);
  const { univer, univerAPI } = createUniver({
    ...editorTheme(),
    locale: type,
    ...resolvedLocale,
    locales: { [type]: mergeLocales(...packs.map((pack) => pack.default)) },
    presets: phone ? presetsForPhone(phone, presets) : presets,
    // The collaboration client's plugins are swapped too: version history has a mobile part in Sheets and none in Docs.
    plugins: phone ? pluginsForPhone(phone, [...sheetPlugins, ...joined?.plugins ?? []]) : [...sheetPlugins, ...joined?.plugins ?? []],
    ...(together ? { collaboration: true as const } : {}),
  });

  const stopTheme = syncEditorTheme(univerAPI, { darkMode: options.presentation?.darkMode });
  const isCommentEditor = dressComments(univer, univerAPI, container, locale);

  try {
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) await together.prepare(univer, univerAPI, "sheet", options, file, container);
    const loaded = together && await together.loadUnit(univer, "sheet", file.id, !options.view) ? univerAPI.getWorkbook(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this spreadsheet.");
    const template = !together && !data ? localTemplate(file.templateId, locale) : undefined;
    const starter = template?.kind === "sheet" && !template.rows
      ? (await import("./sheet-starters")).sheetStarter(template.id) : undefined;
    const initial = data ? rebindSnapshotUnitId(data as IWorkbookData, file.id) : starter?.initial;
    const workbook = loaded || univerAPI.createWorkbook({ ...initial, id: file.id, name: file.name });
    const model = univer.__getInjector().get(IUniverInstanceService).getUnit<WorkbookModel>(file.id);
    // Register =AI(prompt, [range]) so formulas parse without #NAME? and direct the person to evaluate via the Sheets assistant (BP28; SAI-001).
    const aiFormula = univerAPI.getFormula().registerFunction(
      "AI",
      (prompt: unknown) => {
        const text = typeof prompt === "string" ? prompt.trim() : "";
        return text ? `AI: ${text.slice(0, 60)}` : "AI: enter a prompt";
      },
      "Call the workspace AI model from a cell. Evaluate via the Sheets assistant.",
    );
    // A mention is off inside a formula (MN2, decision 0094 point 4): the panel does not open there, and a cell whose
    // text was made a formula while it holds a mention is kept open with the reason; the server refuses it anyway.
    const formulaGuard = together && !options.view ? univerAPI.addEvent(univerAPI.Event.BeforeSheetEditEnd, (event) => {
      const body = event.value.getData().body;
      if (!event.isConfirm || !/^[=\uff1d]/.test(body?.dataStream ?? "") || !holdsMention(body)) return;
      event.cancel = true;
      univer.__getInjector().get(IMessageService).show({ type: MessageType.Warning,
        content: translateText("office.mention.inFormula", "A mention cannot be in a formula. Remove the mention, or write the cell as text.", locale) });
    }) : undefined;
    // A shared workbook opens on its first sheet, as Google's does: the sheet someone else, or a program, last
    // added or chose is theirs.
    const first = loaded?.getSheets().find((each) => !each.isSheetHidden());
    if (first) loaded!.setActiveSheet(first);
    const sheet = workbook.getActiveSheet();
    if (starter) {
      // A chart built before the first formula pass can omit a calculated series.
      await univerAPI.getFormula().onCalculationResultApplied();
      await starter.draw(sheet, univerAPI.Enum.ChartTypeString);
    }
    const rows = template?.rows;
    // A template fills a new file once. A collaborated one starts with it on the server (Editor.tsx).
    if (template && rows?.length) {
      sheet.getRange(0, 0, rows.length, rows[0].length).setValues(rows);
      sheet.getRange(0, 0, 1, rows[0].length).setBackground(templateStyles[template.style].accent).setFontColor("#ffffff").setFontWeight("bold");
      for (let column = 0; column < rows[0].length; column++) sheet.setColumnWidth(column, 134);
    }
    if (options.readOnly) workbook.setEditable(false);

    return {
      api: univerAPI, workbook, injector: univer.__getInjector(), commands: commandBridge(univer),
      readOnly: (locked) => workbook.setEditable(!locked),
      ...(together ? { collaboration: together.collaborationState(univer, univerAPI, file.id, joined!.openHistory) } : {}),
      async focusPassage({ anchor }) {
        if (anchor.kind !== "cell" && anchor.kind !== "range" && anchor.kind !== "chart") return false;
        const target = workbook.getSheetBySheetId(anchor.sheetId);
        if (!target || target.isSheetHidden()) return false;
        if (anchor.kind === "chart") {
          const chart = target.getChart(anchor.chartId);
          if (!chart) return false;
          workbook.setActiveSheet(target);
          const position = chart.getInfo().anchor;
          if (typeof position === "string") {
            const cell = target.getRange(position);
            scrollToCell(target, cell.getRow(), cell.getColumn());
          } else if (position) {
            scrollToCell(target, position.row, position.column);
          }
          univer.__getInjector().get(IDrawingManagerService).focusDrawing([{ unitId: file.id, subUnitId: anchor.sheetId, drawingId: anchor.chartId }]);
          return true;
        }
        const [row, column, lastRow, lastColumn] = anchor.kind === "cell"
          ? [anchor.row, anchor.column, anchor.row, anchor.column] : [anchor.startRow, anchor.startColumn, anchor.endRow, anchor.endColumn];
        if (lastRow >= target.getMaxRows() || lastColumn >= target.getMaxColumns()) return false;
        workbook.setActiveSheet(target);
        target.getRange(row, column, lastRow - row + 1, lastColumn - column + 1).activate();
        scrollToCell(target, row, column);
        return true;
      },
      focusMentionShape(elementId, sheetId) {
        const target = sheetId && workbook.getSheetBySheetId(sheetId);
        if (!target || target.isSheetHidden() || !target.getShapes().some(shape => shape.getId() === elementId)) return false;
        workbook.setActiveSheet(target);
        return focusMentionShape(univer.__getInjector().get(IDrawingManagerService), file.id, elementId, sheetId);
      },
      focusSelectionAnchor(anchor) {
        const parsed = parseSheetRangeTarget(anchor);
        if (!parsed) return false;
        const target = parsed.sheetName ? workbook.getSheetByName(parsed.sheetName) : workbook.getActiveSheet();
        if (!target || target.isSheetHidden()) return false;
        workbook.setActiveSheet(target);
        try {
          const range = target.getRange(parsed.range);
          range.activate();
          scrollToCell(target, range.getRow(), range.getColumn());
          return true;
        } catch {
          return false;
        }
      },
      focusLinkTarget(target) {
        if (!target.range) return false;
        const parsed = parseSheetRangeTarget(target.range);
        if (!parsed) return false;
        const targetSheet = parsed.sheetName ? workbook.getSheetByName(parsed.sheetName) : workbook.getActiveSheet();
        if (!targetSheet || targetSheet.isSheetHidden()) return false;
        workbook.setActiveSheet(targetSheet);
        try {
          const range = targetSheet.getRange(parsed.range);
          range.activate();
          scrollToCell(targetSheet, range.getRow(), range.getColumn());
          return true;
        } catch {
          return false;
        }
      },
      save: () => workbook.save(), dispose: () => { stopTheme(); aiFormula.dispose(); formulaGuard?.dispose(); univer.dispose(); },
      // @ in a cell, in the formula bar and in a shape, on a workbook shared through the workspace server (MN2).
      ...(together && !options.view && !options.presentation ? { mentionHost: { kind: "sheet" as const, isCommentEditor, injector: univer.__getInjector(), shapes: () => shapeTexts(univerAPI, workbook.getSheets().flatMap((sheet) => sheet.getShapes())) } } : {}),
      exchange: {
        imports: ["xlsx", "xls", "csv", "tsv"],
        importFile: (source) => univerAPI.importSheetToSnapshotAsync(source),
        exports: { xlsx: () => univerAPI.exportSheetBySnapshotAsync(workbook.save(), ExchangeFormat.XLSX) },
      },
      // The first rows and columns, within the sheet's own size: an imported sheet can be smaller than the preview.
      preview: () => sheet.getRange(0, 0, Math.min(6, sheet.getMaxRows()), Math.min(5, sheet.getMaxColumns())).getDisplayValues()
        .map((row) => row.map((value) => value.replace(/[\r\n\t]/g, " ").slice(0, 60)).join("\t")).join("\n"),
      zoom: (ratio) => workbook.getActiveSheet().zoom(ratio),
      // What is selected, for a reader such as Copilot (the context protocol): the sheet and the range, and how to read
      // them with the person's own permission through office.sheet.read. The cells themselves are not copied here.
      surface: (saved) => {
        const active = workbook.getActiveSheet();
        const name = active.getSheetName();
        const sheetId = active.getSheetId();
        const range = workbook.getActiveRange()?.getA1Notation();
        return {
          providerId: providerId("office", "sheet"),
          selection: { sheet: name, sheetId, ...(range ? { range } : {}) },
          viewState: {
            sheets: workbook.getSheets().map((each) => each.getSheetName()),
            activeSheet: name,
            sheet: together ? (saved ? { revision: model?.getRev() } : { unsaved: true }) : { standalone: true },
          },
          contentRefs: [
            ...(range ? [capability("office.sheet.read", { id: file.id, sheet: name, sheetId, range }, "The selected cells")] : []),
            capability("office.sheet.read", { id: file.id, sheet: name, sheetId }, "Everything on the open sheet"),
          ],
        };
      },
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
    stopTheme();
    univer.dispose();
    throw error;
  }
};
