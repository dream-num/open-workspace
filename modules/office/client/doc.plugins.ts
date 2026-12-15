import { UniverDocsCalloutPlugin } from "@univerjs-pro/docs-callout";
import { UniverDocsCalloutUIPlugin } from "@univerjs-pro/docs-callout-ui";
import { UniverDocsChartPlugin } from "@univerjs-pro/docs-chart";
import { UniverDocsChartUIPlugin } from "@univerjs-pro/docs-chart-ui";
import { UniverDocsCodePlugin } from "@univerjs-pro/docs-code";
import { UniverDocsCodeUIPlugin } from "@univerjs-pro/docs-code-ui";
import { UniverDocsColumnPlugin } from "@univerjs-pro/docs-column";
import { UniverDocsColumnUIPlugin } from "@univerjs-pro/docs-column-ui";
import { UniverDocsFormulaPlugin } from "@univerjs-pro/docs-formula";
import { UniverDocsFormulaUIPlugin } from "@univerjs-pro/docs-formula-ui";
import { UniverDocsLatexPlugin } from "@univerjs-pro/docs-latex";
import { UniverDocsLatexUIPlugin } from "@univerjs-pro/docs-latex-ui";
import { UniverDocsListPlugin } from "@univerjs-pro/docs-list";
import { UniverDocsListUIPlugin } from "@univerjs-pro/docs-list-ui";
import { UniverDocsQuotePlugin } from "@univerjs-pro/docs-quote";
import { UniverDocsQuoteUIPlugin } from "@univerjs-pro/docs-quote-ui";
import { UniverDocsSdtPlugin } from "@univerjs-pro/docs-sdt";
import { UniverDocsSdtUIPlugin } from "@univerjs-pro/docs-sdt-ui";
import { UniverDocsShapePlugin } from "@univerjs-pro/docs-shape";
import { UniverDocsShapeUIPlugin } from "@univerjs-pro/docs-shape-ui";
import { UniverDocsTablePlugin } from "@univerjs-pro/docs-table";
import { UniverDocsTableUIPlugin } from "@univerjs-pro/docs-table-ui";
import { UniverDocsFindReplacePlugin } from "@univerjs/docs-find-replace";
import { UniverDocsTocPlugin } from "@univerjs/docs-toc";
import { UniverDocsTocUIPlugin } from "@univerjs/docs-toc-ui";
import { UniverFormulaEnginePlugin } from "@univerjs/engine-formula";
import { UniverFindReplacePlugin } from "@univerjs/find-replace";
import { UniverDocsAdvancedPreset } from "@univerjs/preset-docs-advanced";
import { UniverDocsCorePreset } from "@univerjs/preset-docs-core";
import { UniverDocsDrawingPreset } from "@univerjs/preset-docs-drawing";
import { UniverDocsHyperLinkPreset } from "@univerjs/preset-docs-hyper-link";
import { UniverDocsThreadCommentPreset } from "@univerjs/preset-docs-thread-comment";
import { UniverWatermarkPlugin } from "@univerjs/watermark";
import "@univerjs/preset-docs-core/lib/index.css";
import "@univerjs/preset-docs-drawing/lib/index.css";
import "@univerjs/preset-docs-hyper-link/lib/index.css";
import "@univerjs/preset-docs-advanced/lib/index.css";
import "@univerjs/preset-docs-thread-comment/lib/index.css";
import "@univerjs/find-replace/lib/index.css";
import "@univerjs/docs-toc-ui/lib/index.css";
import "@univerjs-pro/chart-ui/lib/index.css";
import "@univerjs-pro/shape-editor-ui/lib/index.css";
import "@univerjs-pro/docs-callout-ui/lib/index.css";
import "@univerjs-pro/docs-chart-ui/lib/index.css";
import "@univerjs-pro/docs-code-ui/lib/index.css";
import "@univerjs-pro/docs-column-ui/lib/index.css";
import "@univerjs-pro/docs-formula-ui/lib/index.css";
import "@univerjs-pro/docs-latex-ui/lib/index.css";
import "@univerjs-pro/docs-list-ui/lib/index.css";
import "@univerjs-pro/docs-quote-ui/lib/index.css";
import "@univerjs-pro/docs-sdt-ui/lib/index.css";
import "@univerjs-pro/docs-shape-ui/lib/index.css";
import "@univerjs-pro/docs-table-ui/lib/index.css";
import "@univerjs-pro/chart-ui/facade";
import "@univerjs-pro/docs-callout/facade";
import "@univerjs-pro/docs-chart/facade";
import "@univerjs-pro/docs-code/facade";
import "@univerjs-pro/docs-column/facade";
import "@univerjs-pro/docs-formula/facade";
import "@univerjs-pro/docs-latex/facade";
import "@univerjs-pro/docs-list/facade";
import "@univerjs-pro/docs-quote/facade";
import "@univerjs-pro/docs-shape/facade";
import "@univerjs-pro/docs-table/facade";
import "@univerjs-pro/engine-chart/facade";
import "@univerjs/watermark/facade";
import "@univerjs/ui/facade";
import { license } from "./license";

// Every Docs capability Univer 1.6.0 ships that runs without a server. The presets come first, in the order
// of the Univer `all-unit` example; the Pro block plugins that have no preset follow, each runtime before its UI.
// The Pro preset also registers the Office exchange client; `universerEndpoint` points it at the workspace server.

// A collaborated document keeps its pictures on the server: the collaboration client takes their storage over.
export const docPresets = (container: HTMLElement, collaborates = false, editorLicense = license) => [
  UniverDocsCorePreset({ container, header: false, toolbar: false, footer: false }),
  UniverDocsDrawingPreset({ collaboration: collaborates }),
  UniverDocsHyperLinkPreset(),
  UniverDocsAdvancedPreset({ license: editorLicense, universerEndpoint: window.location.origin }),
  UniverDocsThreadCommentPreset(),
];

/** Plugins that have no preset. */
export const docPlugins = [
  UniverFindReplacePlugin, UniverDocsFindReplacePlugin,
  UniverDocsTocPlugin, UniverDocsTocUIPlugin,
  UniverDocsColumnPlugin, UniverDocsColumnUIPlugin,
  UniverDocsCalloutPlugin, UniverDocsCalloutUIPlugin,
  UniverDocsChartPlugin, UniverDocsChartUIPlugin,
  UniverDocsCodePlugin, UniverDocsCodeUIPlugin,
  UniverFormulaEnginePlugin, UniverDocsFormulaPlugin, UniverDocsFormulaUIPlugin,
  UniverDocsLatexPlugin, UniverDocsLatexUIPlugin,
  UniverDocsListPlugin, UniverDocsListUIPlugin,
  UniverDocsQuotePlugin, UniverDocsQuoteUIPlugin,
  UniverDocsSdtPlugin, UniverDocsSdtUIPlugin,
  UniverDocsShapePlugin, UniverDocsShapeUIPlugin,
  UniverDocsTablePlugin, UniverDocsTableUIPlugin,
  UniverWatermarkPlugin,
];

// Each preset and UI plugin ships its own locale pack; only the active language is loaded.
export const docLocales = {
  "en-US": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/en-US"), import("@univerjs/preset-docs-drawing/locales/en-US"),
    import("@univerjs/preset-docs-hyper-link/locales/en-US"), import("@univerjs/preset-docs-advanced/locales/en-US"),
    import("@univerjs/preset-docs-thread-comment/locales/en-US"), import("@univerjs/find-replace/locale/en-US"),
    import("@univerjs/docs-toc-ui/locale/en-US"), import("@univerjs/engine-formula/locale/en-US"),
    import("@univerjs-pro/chart-ui/locale/en-US"), import("@univerjs-pro/engine-chart/locale/en-US"),
    import("@univerjs-pro/shape-editor-ui/locale/en-US"), import("@univerjs-pro/docs-callout-ui/locale/en-US"),
    import("@univerjs-pro/docs-chart-ui/locale/en-US"), import("@univerjs-pro/docs-code-ui/locale/en-US"),
    import("@univerjs-pro/docs-column-ui/locale/en-US"), import("@univerjs-pro/docs-formula-ui/locale/en-US"), import("@univerjs-pro/docs-latex-ui/locale/en-US"),
    import("@univerjs-pro/docs-list-ui/locale/en-US"), import("@univerjs-pro/docs-quote-ui/locale/en-US"),
    import("@univerjs-pro/docs-sdt-ui/locale/en-US"), import("@univerjs-pro/docs-shape-ui/locale/en-US"),
    import("@univerjs-pro/docs-table-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/zh-CN"), import("@univerjs/preset-docs-drawing/locales/zh-CN"),
    import("@univerjs/preset-docs-hyper-link/locales/zh-CN"), import("@univerjs/preset-docs-advanced/locales/zh-CN"),
    import("@univerjs/preset-docs-thread-comment/locales/zh-CN"), import("@univerjs/find-replace/locale/zh-CN"),
    import("@univerjs/docs-toc-ui/locale/zh-CN"), import("@univerjs/engine-formula/locale/zh-CN"),
    import("@univerjs-pro/chart-ui/locale/zh-CN"), import("@univerjs-pro/engine-chart/locale/zh-CN"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-CN"), import("@univerjs-pro/docs-callout-ui/locale/zh-CN"),
    import("@univerjs-pro/docs-chart-ui/locale/zh-CN"), import("@univerjs-pro/docs-code-ui/locale/zh-CN"),
    import("@univerjs-pro/docs-column-ui/locale/zh-CN"), import("@univerjs-pro/docs-formula-ui/locale/zh-CN"), import("@univerjs-pro/docs-latex-ui/locale/zh-CN"),
    import("@univerjs-pro/docs-list-ui/locale/zh-CN"), import("@univerjs-pro/docs-quote-ui/locale/zh-CN"),
    import("@univerjs-pro/docs-sdt-ui/locale/zh-CN"), import("@univerjs-pro/docs-shape-ui/locale/zh-CN"),
    import("@univerjs-pro/docs-table-ui/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/ja-JP"), import("@univerjs/preset-docs-drawing/locales/ja-JP"),
    import("@univerjs/preset-docs-hyper-link/locales/ja-JP"), import("@univerjs/preset-docs-advanced/locales/ja-JP"),
    import("@univerjs/preset-docs-thread-comment/locales/ja-JP"), import("@univerjs/find-replace/locale/ja-JP"),
    import("@univerjs/docs-toc-ui/locale/ja-JP"), import("@univerjs/engine-formula/locale/ja-JP"),
    import("@univerjs-pro/chart-ui/locale/ja-JP"), import("@univerjs-pro/engine-chart/locale/ja-JP"),
    import("@univerjs-pro/shape-editor-ui/locale/ja-JP"), import("@univerjs-pro/docs-callout-ui/locale/ja-JP"),
    import("@univerjs-pro/docs-chart-ui/locale/ja-JP"), import("@univerjs-pro/docs-code-ui/locale/ja-JP"),
    import("@univerjs-pro/docs-column-ui/locale/ja-JP"), import("@univerjs-pro/docs-formula-ui/locale/ja-JP"), import("@univerjs-pro/docs-latex-ui/locale/ja-JP"),
    import("@univerjs-pro/docs-list-ui/locale/ja-JP"), import("@univerjs-pro/docs-quote-ui/locale/ja-JP"),
    import("@univerjs-pro/docs-sdt-ui/locale/ja-JP"), import("@univerjs-pro/docs-shape-ui/locale/ja-JP"),
    import("@univerjs-pro/docs-table-ui/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/zh-TW"), import("@univerjs/preset-docs-drawing/locales/zh-TW"),
    import("@univerjs/preset-docs-hyper-link/locales/zh-TW"), import("@univerjs/preset-docs-advanced/locales/zh-TW"),
    import("@univerjs/preset-docs-thread-comment/locales/zh-TW"), import("@univerjs/find-replace/locale/zh-TW"),
    import("@univerjs/docs-toc-ui/locale/zh-TW"), import("@univerjs/engine-formula/locale/zh-TW"),
    import("@univerjs-pro/chart-ui/locale/zh-TW"), import("@univerjs-pro/engine-chart/locale/zh-TW"),
    import("@univerjs-pro/shape-editor-ui/locale/zh-TW"), import("@univerjs-pro/docs-callout-ui/locale/zh-TW"),
    import("@univerjs-pro/docs-chart-ui/locale/zh-TW"), import("@univerjs-pro/docs-code-ui/locale/zh-TW"),
    import("@univerjs-pro/docs-column-ui/locale/zh-TW"), import("@univerjs-pro/docs-formula-ui/locale/zh-TW"), import("@univerjs-pro/docs-latex-ui/locale/zh-TW"),
    import("@univerjs-pro/docs-list-ui/locale/zh-TW"), import("@univerjs-pro/docs-quote-ui/locale/zh-TW"),
    import("@univerjs-pro/docs-sdt-ui/locale/zh-TW"), import("@univerjs-pro/docs-shape-ui/locale/zh-TW"),
    import("@univerjs-pro/docs-table-ui/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/ko-KR"), import("@univerjs/preset-docs-drawing/locales/ko-KR"),
    import("@univerjs/preset-docs-hyper-link/locales/ko-KR"), import("@univerjs/preset-docs-advanced/locales/ko-KR"),
    import("@univerjs/preset-docs-thread-comment/locales/ko-KR"), import("@univerjs/find-replace/locale/ko-KR"),
    import("@univerjs/docs-toc-ui/locale/ko-KR"), import("@univerjs/engine-formula/locale/ko-KR"),
    import("@univerjs-pro/chart-ui/locale/ko-KR"), import("@univerjs-pro/engine-chart/locale/ko-KR"),
    import("@univerjs-pro/shape-editor-ui/locale/ko-KR"), import("@univerjs-pro/docs-callout-ui/locale/ko-KR"),
    import("@univerjs-pro/docs-chart-ui/locale/ko-KR"), import("@univerjs-pro/docs-code-ui/locale/ko-KR"),
    import("@univerjs-pro/docs-column-ui/locale/ko-KR"), import("@univerjs-pro/docs-formula-ui/locale/ko-KR"), import("@univerjs-pro/docs-latex-ui/locale/ko-KR"),
    import("@univerjs-pro/docs-list-ui/locale/ko-KR"), import("@univerjs-pro/docs-quote-ui/locale/ko-KR"),
    import("@univerjs-pro/docs-sdt-ui/locale/ko-KR"), import("@univerjs-pro/docs-shape-ui/locale/ko-KR"),
    import("@univerjs-pro/docs-table-ui/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/fr-FR"), import("@univerjs/preset-docs-drawing/locales/fr-FR"),
    import("@univerjs/preset-docs-hyper-link/locales/fr-FR"), import("@univerjs/preset-docs-advanced/locales/fr-FR"),
    import("@univerjs/preset-docs-thread-comment/locales/fr-FR"), import("@univerjs/find-replace/locale/fr-FR"),
    import("@univerjs/docs-toc-ui/locale/fr-FR"), import("@univerjs/engine-formula/locale/fr-FR"),
    import("@univerjs-pro/chart-ui/locale/fr-FR"), import("@univerjs-pro/engine-chart/locale/fr-FR"),
    import("@univerjs-pro/shape-editor-ui/locale/fr-FR"), import("@univerjs-pro/docs-callout-ui/locale/fr-FR"),
    import("@univerjs-pro/docs-chart-ui/locale/fr-FR"), import("@univerjs-pro/docs-code-ui/locale/fr-FR"),
    import("@univerjs-pro/docs-column-ui/locale/fr-FR"), import("@univerjs-pro/docs-formula-ui/locale/fr-FR"), import("@univerjs-pro/docs-latex-ui/locale/fr-FR"),
    import("@univerjs-pro/docs-list-ui/locale/fr-FR"), import("@univerjs-pro/docs-quote-ui/locale/fr-FR"),
    import("@univerjs-pro/docs-sdt-ui/locale/fr-FR"), import("@univerjs-pro/docs-shape-ui/locale/fr-FR"),
    import("@univerjs-pro/docs-table-ui/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/es-ES"), import("@univerjs/preset-docs-drawing/locales/es-ES"),
    import("@univerjs/preset-docs-hyper-link/locales/es-ES"), import("@univerjs/preset-docs-advanced/locales/es-ES"),
    import("@univerjs/preset-docs-thread-comment/locales/es-ES"), import("@univerjs/find-replace/locale/es-ES"),
    import("@univerjs/docs-toc-ui/locale/es-ES"), import("@univerjs/engine-formula/locale/es-ES"),
    import("@univerjs-pro/chart-ui/locale/es-ES"), import("@univerjs-pro/engine-chart/locale/es-ES"),
    import("@univerjs-pro/shape-editor-ui/locale/es-ES"), import("@univerjs-pro/docs-callout-ui/locale/es-ES"),
    import("@univerjs-pro/docs-chart-ui/locale/es-ES"), import("@univerjs-pro/docs-code-ui/locale/es-ES"),
    import("@univerjs-pro/docs-column-ui/locale/es-ES"), import("@univerjs-pro/docs-formula-ui/locale/es-ES"), import("@univerjs-pro/docs-latex-ui/locale/es-ES"),
    import("@univerjs-pro/docs-list-ui/locale/es-ES"), import("@univerjs-pro/docs-quote-ui/locale/es-ES"),
    import("@univerjs-pro/docs-sdt-ui/locale/es-ES"), import("@univerjs-pro/docs-shape-ui/locale/es-ES"),
    import("@univerjs-pro/docs-table-ui/locale/es-ES"),
  ]),
  // Only the structured-field controls lack German, Brazilian Portuguese and Arabic texts in this SDK release.
  "de-DE": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/de-DE"), import("@univerjs/preset-docs-drawing/locales/de-DE"),
    import("@univerjs/preset-docs-hyper-link/locales/de-DE"), import("@univerjs/preset-docs-advanced/locales/de-DE"),
    import("@univerjs/preset-docs-thread-comment/locales/de-DE"), import("@univerjs/find-replace/locale/de-DE"),
    import("@univerjs/docs-toc-ui/locale/de-DE"), import("@univerjs/engine-formula/locale/de-DE"),
    import("@univerjs-pro/chart-ui/locale/de-DE"), import("@univerjs-pro/engine-chart/locale/de-DE"),
    import("@univerjs-pro/shape-editor-ui/locale/de-DE"), import("@univerjs-pro/docs-callout-ui/locale/de-DE"),
    import("@univerjs-pro/docs-chart-ui/locale/de-DE"), import("@univerjs-pro/docs-code-ui/locale/de-DE"),
    import("@univerjs-pro/docs-column-ui/locale/de-DE"), import("@univerjs-pro/docs-formula-ui/locale/de-DE"), import("@univerjs-pro/docs-latex-ui/locale/de-DE"),
    import("@univerjs-pro/docs-list-ui/locale/de-DE"), import("@univerjs-pro/docs-quote-ui/locale/de-DE"),
    import("@univerjs-pro/docs-sdt-ui/locale/en-US"), import("@univerjs-pro/docs-shape-ui/locale/de-DE"),
    import("@univerjs-pro/docs-table-ui/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/pt-BR"), import("@univerjs/preset-docs-drawing/locales/pt-BR"),
    import("@univerjs/preset-docs-hyper-link/locales/pt-BR"), import("@univerjs/preset-docs-advanced/locales/pt-BR"),
    import("@univerjs/preset-docs-thread-comment/locales/pt-BR"), import("@univerjs/find-replace/locale/pt-BR"),
    import("@univerjs/docs-toc-ui/locale/pt-BR"), import("@univerjs/engine-formula/locale/pt-BR"),
    import("@univerjs-pro/chart-ui/locale/pt-BR"), import("@univerjs-pro/engine-chart/locale/pt-BR"),
    import("@univerjs-pro/shape-editor-ui/locale/pt-BR"), import("@univerjs-pro/docs-callout-ui/locale/pt-BR"),
    import("@univerjs-pro/docs-chart-ui/locale/pt-BR"), import("@univerjs-pro/docs-code-ui/locale/pt-BR"),
    import("@univerjs-pro/docs-column-ui/locale/pt-BR"), import("@univerjs-pro/docs-formula-ui/locale/pt-BR"), import("@univerjs-pro/docs-latex-ui/locale/pt-BR"),
    import("@univerjs-pro/docs-list-ui/locale/pt-BR"), import("@univerjs-pro/docs-quote-ui/locale/pt-BR"),
    import("@univerjs-pro/docs-sdt-ui/locale/en-US"), import("@univerjs-pro/docs-shape-ui/locale/pt-BR"),
    import("@univerjs-pro/docs-table-ui/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/preset-docs-core/locales/ar-SA"), import("@univerjs/preset-docs-drawing/locales/ar-SA"),
    import("@univerjs/preset-docs-hyper-link/locales/ar-SA"), import("@univerjs/preset-docs-advanced/locales/ar-SA"),
    import("@univerjs/preset-docs-thread-comment/locales/ar-SA"), import("@univerjs/find-replace/locale/ar-SA"),
    import("@univerjs/docs-toc-ui/locale/ar-SA"), import("@univerjs/engine-formula/locale/ar-SA"),
    import("@univerjs-pro/chart-ui/locale/ar-SA"), import("@univerjs-pro/engine-chart/locale/ar-SA"),
    import("@univerjs-pro/shape-editor-ui/locale/ar-SA"), import("@univerjs-pro/docs-callout-ui/locale/ar-SA"),
    import("@univerjs-pro/docs-chart-ui/locale/ar-SA"), import("@univerjs-pro/docs-code-ui/locale/ar-SA"),
    import("@univerjs-pro/docs-column-ui/locale/ar-SA"), import("@univerjs-pro/docs-formula-ui/locale/ar-SA"), import("@univerjs-pro/docs-latex-ui/locale/ar-SA"),
    import("@univerjs-pro/docs-list-ui/locale/ar-SA"), import("@univerjs-pro/docs-quote-ui/locale/ar-SA"),
    import("@univerjs-pro/docs-sdt-ui/locale/en-US"), import("@univerjs-pro/docs-shape-ui/locale/ar-SA"),
    import("@univerjs-pro/docs-table-ui/locale/ar-SA"),
  ]),
};
