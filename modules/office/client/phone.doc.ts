import { UniverDocsCalloutMobileUIPlugin } from "@univerjs-pro/docs-callout-ui";
import { UniverDocsChartMobileUIPlugin } from "@univerjs-pro/docs-chart-ui";
import { UniverDocsCodeMobileUIPlugin } from "@univerjs-pro/docs-code-ui";
import { UniverDocsColumnMobileUIPlugin } from "@univerjs-pro/docs-column-ui";
import { UniverDocsFormulaMobileUIPlugin } from "@univerjs-pro/docs-formula-ui";
import { UniverDocsLatexMobileUIPlugin } from "@univerjs-pro/docs-latex-ui";
import { UniverDocsListMobileUIPlugin } from "@univerjs-pro/docs-list-ui";
import { UniverDocsQuoteMobileUIPlugin } from "@univerjs-pro/docs-quote-ui";
import { UniverDocsShapeMobileUIPlugin } from "@univerjs-pro/docs-shape-ui";
import { UniverDocsTableMobileUIPlugin } from "@univerjs-pro/docs-table-ui";
import { UniverDocsDrawingMobileUIPlugin } from "@univerjs/preset-docs-drawing";
import { UniverDocsHyperLinkMobileUIPlugin } from "@univerjs/preset-docs-hyper-link";
import { UniverDocsThreadCommentMobileUIPlugin } from "@univerjs/preset-docs-thread-comment";
import { phonePlugins } from "./phone.ts";
import { sharedPhonePlugins, workbench } from "./phone.shared.ts";

// Docs and Smart Docs on a phone: every feature doc.plugins.ts registers that has a mobile part.
export default phonePlugins([
  ...sharedPhonePlugins, UniverDocsDrawingMobileUIPlugin, UniverDocsHyperLinkMobileUIPlugin, UniverDocsThreadCommentMobileUIPlugin,
  UniverDocsCalloutMobileUIPlugin, UniverDocsChartMobileUIPlugin, UniverDocsCodeMobileUIPlugin, UniverDocsColumnMobileUIPlugin,
  UniverDocsFormulaMobileUIPlugin, UniverDocsLatexMobileUIPlugin, UniverDocsListMobileUIPlugin, UniverDocsQuoteMobileUIPlugin,
  UniverDocsShapeMobileUIPlugin, UniverDocsTableMobileUIPlugin,
], workbench);
