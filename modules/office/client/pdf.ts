import { createElement } from "react";
import { UniverPdfsExchangeClientPlugin } from "@univerjs-pro/pdfs-exchange-client";
import "@univerjs-pro/pdfs-exchange-client/facade";
import { FilePlus2, Highlighter, ImagePlus, MousePointer2, Pencil, Printer, Strikethrough, Type, Underline } from "@open-workspace/client-core/ui/icons";
import { getPdfsEmptySnapshot, PdfEditorToolMode, UniverPdfsPlugin } from "@univerjs-pro/pdfs";
import { UniverPdfEditorPlugin } from "@univerjs-pro/pdfs-editor";
import { UniverPdfsPrintPlugin } from "@univerjs-pro/pdfs-print";
import {
  IPdfEditorRuntimeService, PdfInsertDividerCommand, PdfInsertListCommand, PdfInsertPageCommand, PdfInsertParagraphCommand, PdfInsertTableCommand,
  PdfInsertTextBoxCommand, UniverPdfsUIPlugin,
} from "@univerjs-pro/pdfs-ui";
import { UniverDocsPlugin } from "@univerjs/docs";
import { UniverDocsUIPlugin } from "@univerjs/docs-ui";
import { UniverUIPlugin } from "@univerjs/ui";
import "@univerjs/docs-ui/lib/index.css";
import "@univerjs-pro/pdfs-ui/lib/index.css";
import "@univerjs-pro/pdfs-print/lib/index.css";
import "@univerjs-pro/pdfs/facade";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import { can } from "@open-workspace/client-core/model";
import { phoneFor } from "./phone";
import { commandBridge, packLanguage } from "./commands";
import { watchPermissionAlerts } from "./permission-alerts";
import { createProUniver } from "./pro";
import { rebindSnapshotUnitId } from "./snapshot-unit";
import { syncEditorTheme } from "./theme";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { TableGridPicker } from "./TableGridPicker";
import {
  accessibilityEntry, commandEntry, exportEntry, commandRun, fileMenu, fullScreen, helpMenu, historyTools, notificationSettingsEntry, pickImage, unavailable, undoRedo, zoomMenu, zoomTool, type CommandRef,
} from "./shared";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs-pro/pdfs-ui/locale/en-US"), import("@univerjs-pro/pdfs-print/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs-pro/pdfs-ui/locale/zh-CN"), import("@univerjs-pro/pdfs-print/locale/zh-CN"),
  ]),
  "ja-JP": () => Promise.all([
    import("@univerjs/design/locale/ja-JP"), import("@univerjs/ui/locale/ja-JP"), import("@univerjs/docs-ui/locale/ja-JP"),
    import("@univerjs-pro/pdfs-ui/locale/ja-JP"), import("@univerjs-pro/pdfs-print/locale/ja-JP"),
  ]),
  "zh-TW": () => Promise.all([
    import("@univerjs/design/locale/zh-TW"), import("@univerjs/ui/locale/zh-TW"), import("@univerjs/docs-ui/locale/zh-TW"),
    import("@univerjs-pro/pdfs-ui/locale/zh-TW"), import("@univerjs-pro/pdfs-print/locale/zh-TW"),
  ]),
  "ko-KR": () => Promise.all([
    import("@univerjs/design/locale/ko-KR"), import("@univerjs/ui/locale/ko-KR"), import("@univerjs/docs-ui/locale/ko-KR"),
    import("@univerjs-pro/pdfs-ui/locale/ko-KR"), import("@univerjs-pro/pdfs-print/locale/ko-KR"),
  ]),
  "fr-FR": () => Promise.all([
    import("@univerjs/design/locale/fr-FR"), import("@univerjs/ui/locale/fr-FR"), import("@univerjs/docs-ui/locale/fr-FR"),
    import("@univerjs-pro/pdfs-ui/locale/fr-FR"), import("@univerjs-pro/pdfs-print/locale/fr-FR"),
  ]),
  "es-ES": () => Promise.all([
    import("@univerjs/design/locale/es-ES"), import("@univerjs/ui/locale/es-ES"), import("@univerjs/docs-ui/locale/es-ES"),
    import("@univerjs-pro/pdfs-ui/locale/es-ES"), import("@univerjs-pro/pdfs-print/locale/es-ES"),
  ]),
  "de-DE": () => Promise.all([
    import("@univerjs/design/locale/de-DE"), import("@univerjs/ui/locale/de-DE"), import("@univerjs/docs-ui/locale/de-DE"),
    import("@univerjs-pro/pdfs-ui/locale/de-DE"), import("@univerjs-pro/pdfs-print/locale/de-DE"),
  ]),
  "pt-BR": () => Promise.all([
    import("@univerjs/design/locale/pt-BR"), import("@univerjs/ui/locale/pt-BR"), import("@univerjs/docs-ui/locale/pt-BR"),
    import("@univerjs-pro/pdfs-ui/locale/pt-BR"), import("@univerjs-pro/pdfs-print/locale/pt-BR"),
  ]),
  "ar-SA": () => Promise.all([
    import("@univerjs/design/locale/ar-SA"), import("@univerjs/ui/locale/ar-SA"), import("@univerjs/docs-ui/locale/ar-SA"),
    import("@univerjs-pro/pdfs-ui/locale/ar-SA"), import("@univerjs-pro/pdfs-print/locale/ar-SA"),
  ]),
};

export interface PdfSession extends EditorSession {
  /** Inserts an image from a URL or data URL into the first page. */
  addImage: (source: string) => Promise<unknown>;
}

export const phone = true;

export const mount: MountEditor<PdfSession> = async (container, file, data, options) => {
  const { locale } = options;
  // A document collaborated on through the workspace server (W8) is loaded from it instead of made here.
  const together = options.collaboration ? await import("./collaboration") : undefined;
  const joined = together && await together.collaborationPlugins("pdf", container, false, file.protected, file.id, options.view, options.presentation, file.capabilities);
  const mobile = await phoneFor(options.formFactor, () => import("./phone.pdf"));
  const { univer, newAPI } = await createProUniver(locale, localePacks[packLanguage(locale)](), mobile, Boolean(together), together ? file.id : undefined);
  let stopTheme: (() => void) | undefined;
  try {
    // Like Sheets, Docs and Slides, the PDF editor uses the application's menu bar and toolbar.
    univer.registerPlugin(UniverUIPlugin, mobile ? { container } : { container, ribbonType: "grid", header: false, toolbar: false, footer: false });
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverDocsUIPlugin, { footer: false });
    univer.registerPlugin(UniverPdfsPlugin);
    univer.registerPlugin(UniverPdfEditorPlugin);
    univer.registerPlugin(UniverPdfsUIPlugin, { editor: { enabled: can(file, "canEdit") } });
    if (can(file, "canPrint")) univer.registerPlugin(UniverPdfsPrintPlugin);
    univer.registerPlugin(UniverPdfsExchangeClientPlugin);
    if (joined) together!.register(univer, joined.plugins);

    const api = newAPI();
    stopTheme = syncEditorTheme(api, { darkMode: options.presentation?.darkMode });
    type Data = NonNullable<Parameters<typeof api.createPdf>[0]>;
    watchPermissionAlerts(univer, file, options, joined?.worktree);
    if (together) await together.prepare(univer, api, "pdf", options, file, container);
    const loaded = together && await together.loadUnit(univer, "pdf", file.id, !options.view) ? api.getPdf(file.id) : null;
    if (together && !loaded) throw new Error("The workspace server could not give this PDF.");
    const initial = getPdfsEmptySnapshot(file.id, file.name);
    if (!together && !data && file.templateId) {
      await (await import("./pdf-starters")).preparePdf(initial, file.templateId);
    }
    const pdf = loaded || api.createPdf({ ...(data ? rebindSnapshotUnitId(data as Data, file.id) : initial), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      ...(together ? { collaboration: together.collaborationState(univer, api, file.id, undefined) } : {}),
      focusPassage({ anchor }) {
        if (anchor.kind !== "page") return false;
        const page = pdf.getPageByIndex(anchor.page - 1);
        return !!page && !!univer.__getInjector().get(IPdfEditorRuntimeService).navigateToPage(file.id, page.getId());
      },
      save: () => pdf.save(), dispose: () => { stopTheme?.(); univer.dispose(); },
      exchange: {
        imports: ["pdf"],
        importFile: (source) => api.importPdfToSnapshotAsync(source),
        exports: { pdf: () => api.exportPdfBySnapshotAsync(pdf.save()) },
      },
      preview: () => `${pdf.getPages().length}`,
      zoom: (ratio) => api.executeCommand("pdf.operation.set-zoom-ratio", { zoomRatio: ratio }),
      addImage: async (source) => await pdf.getPageByIndex(0)?.insertImageAsync(source) ?? false,
    };
  } catch (error) {
    stopTheme?.();
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<PdfSession>;

// Commands of the PDF plugins, by ID.
const commands = {
  print: "pdf.operation.print",
  toolMode: "pdf.operation.set-tool-mode",
  toggleView: "pdf.operation.toggle-view",
  inspector: "pdf.operation.toggle-inspector",
  deleteSelection: "pdf.command.delete-selection",
  arrange: "pdf.command.arrange-selection",
  flip: "pdf.command.flip-selection",
  rotate: "pdf.command.rotate-image-selection",
  clearInk: "pdf.command.clear-active-page-ink",
} as const;
// The SDK's editing modes that work on existing content, in the order of Adobe Acrobat's comment tools.
const modes = [
  { mode: PdfEditorToolMode.SELECT, label: "Select", icon: MousePointer2 },
  { mode: PdfEditorToolMode.HIGHLIGHT, label: "Highlight", icon: Highlighter },
  { mode: PdfEditorToolMode.UNDERLINE, label: "Underline", icon: Underline },
  { mode: PdfEditorToolMode.STRIKEOUT, label: "Strikethrough", icon: Strikethrough },
  { mode: PdfEditorToolMode.INK, label: "Draw", icon: Pencil },
];

const insertImage = async ({ session }: Context) => {
  const source = await pickImage();
  return source ? session.addImage(source) : undefined;
};
const execute = (command: { id: string }) => ({ session }: Context) => session.commands.execute(command.id);

// Google has no PDF editor, so the menus keep the arrangement of Docs and Slides and add the SDK's PDF tools.
export function menus(session: PdfSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: CommandRef, params?: object) =>
    commandEntry(session, id, label, target, { params });
  return [
    fileMenu<PdfSession>({
      kind: "pdf",
      downloads: [exportEntry("PDF Document (.pdf)", "pdf")],
      print: commandRun(session, commands.print),
    }),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<PdfSession>(),
      "separator",
      command("edit.delete", "Delete", commands.deleteSelection),
      "separator",
      unavailable("edit.find", "Find and replace", "unsupported", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      command("view.organizer", "Page thumbnails", commands.toggleView, { key: "showOrganizer" }),
      command("view.annotations", "Annotations", commands.toggleView, { key: "showAnnotations" }),
      command("view.continuous", "Continuous scrolling", commands.toggleView, { key: "continuousScroll" }),
      command("view.inspector", "Properties panel", commands.inspector),
      unavailable("view.comments", "Comments", "unsupported"),
      "separator",
      zoomMenu<PdfSession>(),
      fullScreen<PdfSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      { id: "insert.image", label: "Image", run: insertImage },
      command("insert.text", "Text box", PdfInsertTextBoxCommand),
      command("insert.paragraph", "Paragraph", PdfInsertParagraphCommand),
      command("insert.list", "List", PdfInsertListCommand),
      {
        id: "insert.table", label: "Table", reason: "plugin",
        panel: session.commands.has(PdfInsertTableCommand.id)
          ? ({ session: current }, close) => createElement(TableGridPicker, {
            onClose: close,
            onSelect: (rows, columns) => void current.commands.execute(PdfInsertTableCommand.id, { rows, columns }),
          })
          : undefined,
      },
      command("insert.divider", "Horizontal line", PdfInsertDividerCommand),
      "separator",
      command("insert.page", "Page", PdfInsertPageCommand),
    ] },
    { id: "arrange", label: "Arrange", entries: [
      { id: "arrange.order", label: "Order", children: [
        command("arrange.order.forward", "Bring forward", commands.arrange, { delta: 1 }),
        command("arrange.order.backward", "Send backward", commands.arrange, { delta: -1 }),
      ] },
      { id: "arrange.rotate", label: "Rotate", children: [
        command("arrange.rotate.clockwise", "Rotate clockwise 90°", commands.rotate, { direction: "right" }),
        command("arrange.rotate.counter", "Rotate counter-clockwise 90°", commands.rotate, { direction: "left" }),
        command("arrange.rotate.horizontal", "Flip horizontally", commands.flip, { axis: "horizontal" }),
        command("arrange.rotate.vertical", "Flip vertically", commands.flip, { axis: "vertical" }),
      ] },
    ] },
    { id: "tools", label: "Tools", entries: [
      ...modes.map(({ mode, label }) => command(`tools.mode.${mode}`, label, commands.toolMode, { mode })),
      command("tools.clear-ink", "Clear drawings on this page", commands.clearInk),
      "separator",
      notificationSettingsEntry<PdfSession>(),
      accessibilityEntry<PdfSession>(),
    ] },
    helpMenu(session, false),
  ];
}

export function toolbar(session: PdfSession): ToolEntry<Context>[] {
  const run = (target: CommandRef, params?: object) => commandRun(session, target, params);
  return [
    ...historyTools<PdfSession>(),
    { type: "button", id: "tool.print", label: "Print", icon: Printer, run: run(commands.print) },
    "separator",
    zoomTool<PdfSession>(),
    "separator",
    ...modes.map(({ mode, label, icon }): ToolEntry<Context> => (
      { type: "button", id: `tool.mode.${mode}`, label, icon, run: run(commands.toolMode, { mode }) })),
    "separator",
    { type: "button", id: "tool.text", label: "Text box", icon: Type, showLabel: true, run: execute(PdfInsertTextBoxCommand) },
    { type: "button", id: "tool.image", label: "Image", icon: ImagePlus, showLabel: true, run: insertImage },
    "separator",
    { type: "button", id: "tool.page", label: "Page", icon: FilePlus2, showLabel: true, run: execute(PdfInsertPageCommand) },
  ];
}
