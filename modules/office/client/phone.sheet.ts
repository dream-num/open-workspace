import { UniverSheetsChartMobileUIPlugin } from "@univerjs-pro/sheets-chart-ui";
import { UniverSheetsHistoryMobileUIPlugin, UniverSheetsHistoryUIPlugin } from "@univerjs-pro/sheets-history-ui";
import { UniverSheetsOutlineMobileUIPlugin } from "@univerjs-pro/sheets-outline-ui";
import { UniverSheetsPivotTableMobileUIPlugin } from "@univerjs-pro/sheets-pivot-ui";
import { UniverSheetsPrintMobileUIPlugin } from "@univerjs-pro/sheets-print";
import { UniverSheetsShapeMobileUIPlugin } from "@univerjs-pro/sheets-shape-ui";
import { UniverSheetSparklineMobileUIPlugin } from "@univerjs-pro/sheets-sparkline-ui";
import { UniverSheetsConditionalFormattingMobileUIPlugin } from "@univerjs/preset-sheets-conditional-formatting";
import { UniverSheetsFormulaMobileUIPlugin, UniverSheetsNumfmtMobileUIPlugin } from "@univerjs/preset-sheets-core";
import { UniverSheetsDrawingMobileUIPlugin } from "@univerjs/preset-sheets-drawing";
import { UniverSheetsFindReplaceMobileUIPlugin } from "@univerjs/preset-sheets-find-replace";
import { UniverSheetsHyperLinkMobileUIPlugin } from "@univerjs/preset-sheets-hyper-link";
import { UniverSheetsSortMobileUIPlugin } from "@univerjs/preset-sheets-sort";
import { UniverSheetsTableMobileUIPlugin } from "@univerjs/preset-sheets-table";
import { UniverSheetsThreadCommentMobileUIPlugin } from "@univerjs/preset-sheets-thread-comment";
import { UniverSheetsCrosshairHighlightMobileUIPlugin } from "@univerjs/sheets-crosshair-highlight";
import { UniverSheetsDataValidationMobileUIPlugin } from "@univerjs/sheets-data-validation-ui";
import { UniverSheetsFilterMobileUIPlugin } from "@univerjs/sheets-filter-ui";
import { UniverSheetsMobileUIPlugin } from "@univerjs/sheets-ui";
import { phonePlugins } from "./phone.ts";
import { sharedPhonePlugins, workbench } from "./phone.shared.ts";

// Sheets on a phone: every feature sheet.plugins.ts and the collaboration client register that has a mobile part.
// Version history's mobile part has a name of its own, so it is paired with the desktop plugin it replaces.
export default phonePlugins([
  ...sharedPhonePlugins, UniverSheetsMobileUIPlugin, UniverSheetsFormulaMobileUIPlugin, UniverSheetsNumfmtMobileUIPlugin,
  UniverSheetsDrawingMobileUIPlugin, UniverSheetsConditionalFormattingMobileUIPlugin, UniverSheetsFilterMobileUIPlugin,
  UniverSheetsHyperLinkMobileUIPlugin, UniverSheetsDataValidationMobileUIPlugin, UniverSheetsFindReplaceMobileUIPlugin,
  UniverSheetsSortMobileUIPlugin, UniverSheetsTableMobileUIPlugin, UniverSheetsThreadCommentMobileUIPlugin,
  UniverSheetsCrosshairHighlightMobileUIPlugin, UniverSheetsChartMobileUIPlugin, UniverSheetsOutlineMobileUIPlugin,
  UniverSheetsPivotTableMobileUIPlugin, UniverSheetsPrintMobileUIPlugin,
  UniverSheetsShapeMobileUIPlugin, UniverSheetSparklineMobileUIPlugin,
], workbench, { desktop: UniverSheetsHistoryUIPlugin, mobile: UniverSheetsHistoryMobileUIPlugin });
