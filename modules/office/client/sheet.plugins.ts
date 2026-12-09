import { UniverSheetsAdvancedPreset } from "@univerjs/preset-sheets-advanced";
import { UniverSheetsConditionalFormattingPreset } from "@univerjs/preset-sheets-conditional-formatting";
import { UniverSheetsCorePreset } from "@univerjs/preset-sheets-core";
import { UniverSheetsDataValidationPreset } from "@univerjs/preset-sheets-data-validation";
import { UniverSheetsDrawingPreset } from "@univerjs/preset-sheets-drawing";
import { UniverSheetsFilterPreset } from "@univerjs/preset-sheets-filter";
import { UniverSheetsFindReplacePreset } from "@univerjs/preset-sheets-find-replace";
import { UniverSheetsHyperLinkPreset } from "@univerjs/preset-sheets-hyper-link";
import { UniverSheetsNotePreset } from "@univerjs/preset-sheets-note";
import { UniverSheetsSortPreset } from "@univerjs/preset-sheets-sort";
import { UniverSheetsTablePreset } from "@univerjs/preset-sheets-table";
import { UniverSheetsThreadCommentPreset } from "@univerjs/preset-sheets-thread-comment";
import { UniverSheetsCrosshairHighlightPlugin } from "@univerjs/sheets-crosshair-highlight";
import { UniverWatermarkPlugin } from "@univerjs/watermark";
import "@univerjs/preset-sheets-core/lib/index.css";
import "@univerjs/preset-sheets-drawing/lib/index.css";
import "@univerjs/preset-sheets-conditional-formatting/lib/index.css";
import "@univerjs/preset-sheets-filter/lib/index.css";
import "@univerjs/preset-sheets-hyper-link/lib/index.css";
import "@univerjs/preset-sheets-data-validation/lib/index.css";
import "@univerjs/preset-sheets-find-replace/lib/index.css";
import "@univerjs/preset-sheets-note/lib/index.css";
import "@univerjs/preset-sheets-sort/lib/index.css";
import "@univerjs/preset-sheets-table/lib/index.css";
import "@univerjs/preset-sheets-thread-comment/lib/index.css";
import "@univerjs/preset-sheets-advanced/lib/index.css";
import "@univerjs/sheets-crosshair-highlight/lib/index.css";
import "@univerjs/sheets-crosshair-highlight/facade";
import "@univerjs/watermark/facade";
import { license } from "./license";

// Every Sheets capability Univer 1.6.0 ships that runs without a server. The order follows the Univer
// `all-unit` example: the open-source features first, then the Pro preset, then comments.
// The Pro preset also registers the Office exchange client; `universerEndpoint` points it at the workspace server.

// A collaborated spreadsheet keeps its pictures on the server: the collaboration client takes their storage over.
export const sheetPresets = (container: HTMLElement, collaborates = false, editorLicense = license, readOnly = false) => [
  UniverSheetsCorePreset(readOnly
    ? { container, header: false, toolbar: false, formulaBar: false }
    : { container, header: true, toolbar: false, formulaBar: true }),
  UniverSheetsDrawingPreset({ collaboration: collaborates }),
  UniverSheetsConditionalFormattingPreset(),
  UniverSheetsFilterPreset(),
  UniverSheetsHyperLinkPreset(),
  UniverSheetsDataValidationPreset(),
  UniverSheetsFindReplacePreset(),
  UniverSheetsNotePreset(),
  UniverSheetsSortPreset(),
  UniverSheetsTablePreset(),
  UniverSheetsAdvancedPreset({
    license: editorLicense, universerEndpoint: window.location.origin,
    // An imported file gets at least the grid of a new Google spreadsheet, however small its data is.
    exchangeClientOptions: { minSheetRowCount: 1000, minSheetColumnCount: 26 },
  }),
  UniverSheetsThreadCommentPreset(),
];

/** Plugins that have no preset. */
export const sheetPlugins = [UniverSheetsCrosshairHighlightPlugin, UniverWatermarkPlugin];

// Each preset ships its own locale pack; only the active language is loaded.
export const sheetLocales = {
  "en-US": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/en-US"), import("@univerjs/preset-sheets-drawing/locales/en-US"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/en-US"), import("@univerjs/preset-sheets-filter/locales/en-US"),
    import("@univerjs/preset-sheets-hyper-link/locales/en-US"), import("@univerjs/preset-sheets-data-validation/locales/en-US"),
    import("@univerjs/preset-sheets-find-replace/locales/en-US"), import("@univerjs/preset-sheets-note/locales/en-US"),
    import("@univerjs/preset-sheets-sort/locales/en-US"), import("@univerjs/preset-sheets-table/locales/en-US"),
    import("@univerjs/preset-sheets-advanced/locales/en-US"), import("@univerjs/preset-sheets-thread-comment/locales/en-US"),
    import("@univerjs/sheets-crosshair-highlight/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/zh-CN"), import("@univerjs/preset-sheets-drawing/locales/zh-CN"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/zh-CN"), import("@univerjs/preset-sheets-filter/locales/zh-CN"),
    import("@univerjs/preset-sheets-hyper-link/locales/zh-CN"), import("@univerjs/preset-sheets-data-validation/locales/zh-CN"),
    import("@univerjs/preset-sheets-find-replace/locales/zh-CN"), import("@univerjs/preset-sheets-note/locales/zh-CN"),
    import("@univerjs/preset-sheets-sort/locales/zh-CN"), import("@univerjs/preset-sheets-table/locales/zh-CN"),
    import("@univerjs/preset-sheets-advanced/locales/zh-CN"), import("@univerjs/preset-sheets-thread-comment/locales/zh-CN"),
    import("@univerjs/sheets-crosshair-highlight/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/ja-JP"), import("@univerjs/preset-sheets-drawing/locales/ja-JP"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/ja-JP"), import("@univerjs/preset-sheets-filter/locales/ja-JP"),
    import("@univerjs/preset-sheets-hyper-link/locales/ja-JP"), import("@univerjs/preset-sheets-data-validation/locales/ja-JP"),
    import("@univerjs/preset-sheets-find-replace/locales/ja-JP"), import("@univerjs/preset-sheets-note/locales/ja-JP"),
    import("@univerjs/preset-sheets-sort/locales/ja-JP"), import("@univerjs/preset-sheets-table/locales/ja-JP"),
    import("@univerjs/preset-sheets-advanced/locales/ja-JP"), import("@univerjs/preset-sheets-thread-comment/locales/ja-JP"),
    import("@univerjs/sheets-crosshair-highlight/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/zh-TW"), import("@univerjs/preset-sheets-drawing/locales/zh-TW"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/zh-TW"), import("@univerjs/preset-sheets-filter/locales/zh-TW"),
    import("@univerjs/preset-sheets-hyper-link/locales/zh-TW"), import("@univerjs/preset-sheets-data-validation/locales/zh-TW"),
    import("@univerjs/preset-sheets-find-replace/locales/zh-TW"), import("@univerjs/preset-sheets-note/locales/zh-TW"),
    import("@univerjs/preset-sheets-sort/locales/zh-TW"), import("@univerjs/preset-sheets-table/locales/zh-TW"),
    import("@univerjs/preset-sheets-advanced/locales/zh-TW"), import("@univerjs/preset-sheets-thread-comment/locales/zh-TW"),
    import("@univerjs/sheets-crosshair-highlight/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/ko-KR"), import("@univerjs/preset-sheets-drawing/locales/ko-KR"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/ko-KR"), import("@univerjs/preset-sheets-filter/locales/ko-KR"),
    import("@univerjs/preset-sheets-hyper-link/locales/ko-KR"), import("@univerjs/preset-sheets-data-validation/locales/ko-KR"),
    import("@univerjs/preset-sheets-find-replace/locales/ko-KR"), import("@univerjs/preset-sheets-note/locales/ko-KR"),
    import("@univerjs/preset-sheets-sort/locales/ko-KR"), import("@univerjs/preset-sheets-table/locales/ko-KR"),
    import("@univerjs/preset-sheets-advanced/locales/ko-KR"), import("@univerjs/preset-sheets-thread-comment/locales/ko-KR"),
    import("@univerjs/sheets-crosshair-highlight/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/fr-FR"), import("@univerjs/preset-sheets-drawing/locales/fr-FR"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/fr-FR"), import("@univerjs/preset-sheets-filter/locales/fr-FR"),
    import("@univerjs/preset-sheets-hyper-link/locales/fr-FR"), import("@univerjs/preset-sheets-data-validation/locales/fr-FR"),
    import("@univerjs/preset-sheets-find-replace/locales/fr-FR"), import("@univerjs/preset-sheets-note/locales/fr-FR"),
    import("@univerjs/preset-sheets-sort/locales/fr-FR"), import("@univerjs/preset-sheets-table/locales/fr-FR"),
    import("@univerjs/preset-sheets-advanced/locales/fr-FR"), import("@univerjs/preset-sheets-thread-comment/locales/fr-FR"),
    import("@univerjs/sheets-crosshair-highlight/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/es-ES"), import("@univerjs/preset-sheets-drawing/locales/es-ES"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/es-ES"), import("@univerjs/preset-sheets-filter/locales/es-ES"),
    import("@univerjs/preset-sheets-hyper-link/locales/es-ES"), import("@univerjs/preset-sheets-data-validation/locales/es-ES"),
    import("@univerjs/preset-sheets-find-replace/locales/es-ES"), import("@univerjs/preset-sheets-note/locales/es-ES"),
    import("@univerjs/preset-sheets-sort/locales/es-ES"), import("@univerjs/preset-sheets-table/locales/es-ES"),
    import("@univerjs/preset-sheets-advanced/locales/es-ES"), import("@univerjs/preset-sheets-thread-comment/locales/es-ES"),
    import("@univerjs/sheets-crosshair-highlight/locale/es-ES"),
  ]),
  "de-DE": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/de-DE"), import("@univerjs/preset-sheets-drawing/locales/de-DE"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/de-DE"), import("@univerjs/preset-sheets-filter/locales/de-DE"),
    import("@univerjs/preset-sheets-hyper-link/locales/de-DE"), import("@univerjs/preset-sheets-data-validation/locales/de-DE"),
    import("@univerjs/preset-sheets-find-replace/locales/de-DE"), import("@univerjs/preset-sheets-note/locales/de-DE"),
    import("@univerjs/preset-sheets-sort/locales/de-DE"), import("@univerjs/preset-sheets-table/locales/de-DE"),
    import("@univerjs/preset-sheets-advanced/locales/de-DE"), import("@univerjs/preset-sheets-thread-comment/locales/de-DE"),
    import("@univerjs/sheets-crosshair-highlight/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/pt-BR"), import("@univerjs/preset-sheets-drawing/locales/pt-BR"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/pt-BR"), import("@univerjs/preset-sheets-filter/locales/pt-BR"),
    import("@univerjs/preset-sheets-hyper-link/locales/pt-BR"), import("@univerjs/preset-sheets-data-validation/locales/pt-BR"),
    import("@univerjs/preset-sheets-find-replace/locales/pt-BR"), import("@univerjs/preset-sheets-note/locales/pt-BR"),
    import("@univerjs/preset-sheets-sort/locales/pt-BR"), import("@univerjs/preset-sheets-table/locales/pt-BR"),
    import("@univerjs/preset-sheets-advanced/locales/pt-BR"), import("@univerjs/preset-sheets-thread-comment/locales/pt-BR"),
    import("@univerjs/sheets-crosshair-highlight/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/preset-sheets-core/locales/ar-SA"), import("@univerjs/preset-sheets-drawing/locales/ar-SA"),
    import("@univerjs/preset-sheets-conditional-formatting/locales/ar-SA"), import("@univerjs/preset-sheets-filter/locales/ar-SA"),
    import("@univerjs/preset-sheets-hyper-link/locales/ar-SA"), import("@univerjs/preset-sheets-data-validation/locales/ar-SA"),
    import("@univerjs/preset-sheets-find-replace/locales/ar-SA"), import("@univerjs/preset-sheets-note/locales/ar-SA"),
    import("@univerjs/preset-sheets-sort/locales/ar-SA"), import("@univerjs/preset-sheets-table/locales/ar-SA"),
    import("@univerjs/preset-sheets-advanced/locales/ar-SA"), import("@univerjs/preset-sheets-thread-comment/locales/ar-SA"),
    import("@univerjs/sheets-crosshair-highlight/locale/ar-SA"),
  ]),
};
