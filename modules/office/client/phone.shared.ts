import type { Plugin, PluginCtor } from "@univerjs/core";
import { UniverChartMobileUIPlugin } from "@univerjs-pro/chart-ui";
import { UniverShapeEditorMobileUIPlugin } from "@univerjs-pro/shape-editor-ui";
import { UniverDocsMobileUIPlugin } from "@univerjs/docs-ui";
import { UniverDrawingMobileUIPlugin } from "@univerjs/drawing-ui";
import { UniverFindReplaceMobileUIPlugin } from "@univerjs/find-replace";
import { UniverThreadCommentMobileUIPlugin } from "@univerjs/preset-docs-thread-comment";
import { UniverMobileUIPlugin, UniverUIPlugin } from "@univerjs/ui";

/** What every product's mobile interface is built on: the workbench, text, drawings, charts, shapes, search, comments. */
export const sharedPhonePlugins: PluginCtor<Plugin>[] = [
  UniverDocsMobileUIPlugin, UniverDrawingMobileUIPlugin, UniverFindReplaceMobileUIPlugin, UniverThreadCommentMobileUIPlugin,
  UniverChartMobileUIPlugin, UniverShapeEditorMobileUIPlugin,
];

export const workbench = { desktop: UniverUIPlugin as PluginCtor<Plugin>, mobile: UniverMobileUIPlugin as PluginCtor<Plugin> };
