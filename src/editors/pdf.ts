import { FilePlus2, ImagePlus, Type } from "lucide-react";
import { getPdfsEmptySnapshot, UniverPdfsPlugin } from "@univerjs-pro/pdfs";
import { UniverPdfEditorPlugin } from "@univerjs-pro/pdfs-editor";
import {
  PdfInsertDividerCommand, PdfInsertListCommand, PdfInsertPageCommand, PdfInsertParagraphCommand, PdfInsertTableCommand,
  PdfInsertTextBoxCommand, UniverPdfsUIPlugin,
} from "@univerjs-pro/pdfs-ui";
import { UniverDocsPlugin } from "@univerjs/docs";
import { UniverDocsUIPlugin } from "@univerjs/docs-ui";
import { UniverUIPlugin } from "@univerjs/ui";
import "@univerjs/docs-ui/lib/index.css";
import "@univerjs-pro/pdfs-ui/lib/index.css";
import "@univerjs-pro/pdfs/facade";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import { commandBridge } from "./commands";
import { createProUniver } from "./pro";
import type { EditorContext, EditorSession, MountEditor } from "./session";
import { commandEntry, fileMenu, fullScreen, helpMenu, historyTools, pickImage, unavailable, undoRedo } from "./shared";

const localePacks = {
  "en-US": () => Promise.all([
    import("@univerjs/design/locale/en-US"), import("@univerjs/ui/locale/en-US"), import("@univerjs/docs-ui/locale/en-US"),
    import("@univerjs-pro/pdfs-ui/locale/en-US"),
  ]),
  "zh-CN": () => Promise.all([
    import("@univerjs/design/locale/zh-CN"), import("@univerjs/ui/locale/zh-CN"), import("@univerjs/docs-ui/locale/zh-CN"),
    import("@univerjs-pro/pdfs-ui/locale/zh-CN"),
  ]),
};

export interface PdfSession extends EditorSession {
  /** Inserts an image from a URL or data URL into the first page. */
  addImage: (source: string) => Promise<unknown>;
}

export const mount: MountEditor<PdfSession> = async (container, file, data, { locale }) => {
  const { univer, newAPI } = await createProUniver(locale, localePacks[locale]());
  try {
    // Like Sheets, Docs and Slides, the PDF editor uses the application's menu bar and toolbar.
    univer.registerPlugin(UniverUIPlugin, { container, ribbonType: "grid", header: false, toolbar: false, footer: false });
    univer.registerPlugin(UniverDocsPlugin);
    univer.registerPlugin(UniverDocsUIPlugin);
    univer.registerPlugin(UniverPdfsPlugin);
    univer.registerPlugin(UniverPdfEditorPlugin);
    univer.registerPlugin(UniverPdfsUIPlugin);

    const api = newAPI();
    type Data = NonNullable<Parameters<typeof api.createPdf>[0]>;
    const pdf = api.createPdf({ ...(data as Data | undefined ?? getPdfsEmptySnapshot(file.id, file.name)), id: file.id, name: file.name });
    return {
      api, commands: commandBridge(univer),
      save: () => pdf.save(), dispose: () => univer.dispose(),
      preview: () => `${pdf.getPages().length}`,
      zoom: () => undefined,
      addImage: async (source) => await pdf.getPageByIndex(0)?.insertImageAsync(source) ?? false,
    };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};

type Context = EditorContext<PdfSession>;

const insertImage = async ({ session }: Context) => {
  const source = await pickImage();
  return source ? session.addImage(source) : undefined;
};
const execute = (command: { id: string }) => ({ session }: Context) => session.commands.execute(command.id);

export function menus(session: PdfSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: { id: string }, params?: object) =>
    commandEntry(session, id, label, target, { params });
  return [
    fileMenu<PdfSession>([unavailable("file.download.pdf", "PDF (.pdf)", "server")]),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<PdfSession>(),
      "separator",
      unavailable("edit.find", "Find and replace", "unsupported", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      unavailable("view.comments", "Comments", "unsupported"),
      "separator",
      fullScreen<PdfSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      { id: "insert.image", label: "Image", run: insertImage },
      command("insert.text", "Text box", PdfInsertTextBoxCommand),
      command("insert.paragraph", "Paragraph", PdfInsertParagraphCommand),
      command("insert.list", "List", PdfInsertListCommand),
      { id: "insert.table", label: "Table", children: [2, 3, 4, 5].map((size) =>
        command(`insert.table.${size}`, `${size} × ${size}`, PdfInsertTableCommand, { rows: size, columns: size })) },
      command("insert.divider", "Horizontal line", PdfInsertDividerCommand),
      "separator",
      command("insert.page", "Page", PdfInsertPageCommand),
    ] },
    { id: "tools", label: "Tools", entries: [unavailable("tools.accessibility", "Accessibility", "unsupported")] },
    helpMenu<PdfSession>(),
  ];
}

export function toolbar(): ToolEntry<Context>[] {
  return [
    ...historyTools<PdfSession>(),
    "separator",
    { type: "button", id: "tool.text", label: "Text box", icon: Type, showLabel: true, run: execute(PdfInsertTextBoxCommand) },
    { type: "button", id: "tool.image", label: "Image", icon: ImagePlus, showLabel: true, run: insertImage },
    "separator",
    { type: "button", id: "tool.page", label: "Page", icon: FilePlus2, showLabel: true, run: execute(PdfInsertPageCommand) },
  ];
}
