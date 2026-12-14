import { session as readAccountSession } from "@open-workspace/client-core/account";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { contentRevision } from "@open-workspace/core/files";
import { translateEntry } from "./translation-entry";
import { buildDocParagraphEvidenceTarget } from "./evidence-anchor";
import { resolvePinnedFileRevision } from "./historical-snapshot";
import {
  AlignCenter, AlignJustify, AlignLeft, AlignRight, Baseline, Bold, Highlighter, ImagePlus, IndentDecrease,
  IndentIncrease, Italic, Link, List, ListChecks, ListOrdered, MessageSquarePlus, PaintRoller, Printer,
  RemoveFormatting, Underline, UnfoldVertical,
} from "@open-workspace/client-core/ui/icons";
import { NamedStyleType, PresetListType, SectionType } from "@univerjs/core";
import {
  AlignCenterCommand, AlignJustifyCommand, AlignLeftCommand, AlignRightCommand, BulletListCommand, CheckListCommand,
  CreateDocTableCommand, DeleteLeftCommand, DocCopyCommand, DocCutCommand, DocPasteCommand, DocSelectAllCommand,
  DocTableDeleteColumnsCommand, DocTableDeleteRowsCommand, DocTableDeleteTableCommand, DocTableInsertColumnLeftCommand,
  DocTableInsertColumnRightCommand, DocTableInsertRowAboveCommand, DocTableInsertRowBellowCommand, HorizontalLineCommand,
  OrderListCommand, ResetInlineFormatTextBackgroundColorCommand, ResetInlineFormatTextColorCommand, SetInlineFormatBoldCommand, SetInlineFormatFontFamilyCommand, SetInlineFormatFontSizeCommand,
  SetInlineFormatItalicCommand, SetInlineFormatStrikethroughCommand, SetInlineFormatSubscriptCommand,
  SetInlineFormatSuperscriptCommand, SetInlineFormatTextBackgroundColorCommand, SetInlineFormatTextColorCommand, SetInlineFormatUnderlineCommand,
  SetParagraphNamedStyleCommand,
} from "@univerjs/docs-ui";
import { DocumentEditArea } from "@univerjs/engine-render";
import { translate } from "@open-workspace/client-core/i18n";
import type { MenuEntry, MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import type { DocSession } from "./doc";
import type { EditorContext } from "./session";
import { shapes } from "./shapes";
import {
  commandEntry, driveImageEntry, exportEntry, noExport, commandRun, fileMenu, findReplace, fontOptions, fullScreen, helpMenu, historyTools, sizeOptions, unavailable,
  undoRedo, watermarkMenu, zoomTool, type CommandRef,
} from "./shared";

// The menu structure, order and shortcuts follow Google Docs as captured on 2026-11-19.
// docs/ui/menus/docs.md records the decision for every entry.
// Commands of feature plugins are referenced by ID: several packages do not export them.

type Context = EditorContext<DocSession>;

// The SDK's list presets, described as its own documentation describes them.
const bullets = [
  [PresetListType.BULLET_LIST, "Filled circles"], [PresetListType.BULLET_LIST_1, "Diamonds and arrows"], [PresetListType.BULLET_LIST_2, "Check marks"],
  [PresetListType.BULLET_LIST_3, "Squares and diamonds"], [PresetListType.BULLET_LIST_4, "Stars"], [PresetListType.BULLET_LIST_5, "Arrows"],
] as const;
const numberings = [
  [PresetListType.ORDER_LIST, "1, a, i"], [PresetListType.ORDER_LIST_1, "1), a), i)"], [PresetListType.ORDER_LIST_2, "1., 1.1., 1.1.1."],
  [PresetListType.ORDER_LIST_3, "A, a, i"], [PresetListType.ORDER_LIST_4, "A, 1, i"], [PresetListType.ORDER_LIST_5, "01, a, i"],
] as const;
const styles = [
  { value: String(NamedStyleType.NORMAL_TEXT), label: "Normal text" }, { value: String(NamedStyleType.TITLE), label: "Title" },
  { value: String(NamedStyleType.SUBTITLE), label: "Subtitle" },
  { value: String(NamedStyleType.HEADING_1), label: "Heading 1" }, { value: String(NamedStyleType.HEADING_2), label: "Heading 2" },
  { value: String(NamedStyleType.HEADING_3), label: "Heading 3" }, { value: String(NamedStyleType.HEADING_4), label: "Heading 4" },
  { value: String(NamedStyleType.HEADING_5), label: "Heading 5" },
];
// Content controls of the SDK, the counterpart of Google's dropdown and date chips.
const controls = [
  { kind: "text", label: "Plain text" }, { kind: "richText", label: "Rich text" }, { kind: "checkbox", label: "Checkbox" },
  { kind: "dropDownList", label: "Dropdown" }, { kind: "date", label: "Date" }, { kind: "picture", label: "Picture" },
];

// Commands of the feature plugins, by ID.
const commands = {
  print: "docs.operation.print",
  pageSetup: "docs.operation.open-page-setting",
  protection: "doc.operation.open-permission-panel",
  paintFormat: "ui.operation.activate-format-painter",
  clearFormatting: "ui.command.clear-formatting",
  image: "doc.command.insert-float-image",
  imageOptions: "sidebar.operation.doc-image",
  link: "doc.operation.show-hyper-link-edit-popup",
  shape: "doc.command.menu-insert-shape",
  chart: "doc.operation.open-doc-chart-insert-dialog",
  equation: "docs-latex.operation.open-formula-popup",
  formula: "docs-formula.operation.open-editor",
  sectionBreak: "docs.operation.insert-section-break",
  columnBreak: "docs.operation.insert-column-break",
  headerFooter: "doc.command.open-header-footer-panel",
  tableOfContents: "doc.operation.insert-table-of-contents",
  footnote: "docs.operation.insert-footnote",
  endnote: "docs.operation.insert-endnote",
  callout: "docs-callout.command.insert",
  code: "docs-code.command.insert",
  quote: "docs-quote.command.insert",
  columns: "doc.command.menu-insert-column-group",
  control: "doc.command.insert-sdt",
  comment: "docs.operation.start-add-comment",
  commentPanel: "docs.operation.toggle-comment-panel",
  paragraph: "sidebar.operation.doc-paragraph-setting-panel",
  section: "sidebar.operation.doc-section-setting-panel",
  indent: "doc.command.change-list-nesting-level",
} as const;

const execute = (command: { id: string }, params?: object) => ({ session }: Context) => session.commands.execute(command.id, params);
// Univer offers page features (notes, breaks, headers) only with pages, and column blocks only without them.
const needsPages = { blocked: ({ session }: Context) => session.pageless() && "pages" as const };
const needsPageless = { blocked: ({ session }: Context) => !session.pageless() && "pageless" as const };

/** The document as text: one line per paragraph, without the control characters that mark tables and embedded objects. */
function plainText(session: DocSession) {
  return (session.document.getBody().dataStream ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, "").trimEnd() + "\n";
}

/** Counts like Google Docs: words are separated by white space, and each CJK character is a word. */
function wordCount({ session, locale }: Context) {
  // Control characters mark paragraphs, tables and embedded objects in the stream.
  const text = (session.document.getBody().dataStream ?? "").replace(/[\u0000-\u001f]/g, " ");
  const ideographs = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
  const words = (text.match(ideographs)?.length ?? 0) + text.replace(ideographs, " ").split(/\s+/).filter(Boolean).length;
  const characters = Array.from(text.replace(/\s/g, "")).length;
  return session.api.showMessage({
    content: translate("office.wordCount", locale, { words, characters }),
  });
}

/**
 * Leaves out the entries the document's format rules out. Docs and Smart Docs each keep one format, so an entry
 * of the other format could never run and would only sit there disabled.
 */
function forFormat(session: DocSession, entries: MenuEntry<Context>[]): MenuEntry<Context>[] {
  const kept = entries.flatMap((entry): MenuEntry<Context>[] => {
    if (entry === "separator") return [entry];
    const reason = entry.blocked?.({ session } as Context);
    if (reason === "pages" || reason === "pageless") return [];
    if (!entry.children) return [entry];
    const children = forFormat(session, entry.children);
    return children.length ? [{ ...entry, children }] : [];
  });
  // Removing entries can leave separators at the edges or next to each other.
  return kept.filter((entry, index) => entry !== "separator"
    || (index > 0 && index < kept.length - 1 && kept[index - 1] !== "separator"));
}

export function menus(session: DocSession): MenuGroup<Context>[] {
  return allMenus(session).map((group) => ({ ...group, entries: forFormat(session, group.entries) }));
}

function allMenus(session: DocSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: CommandRef, extra?: Parameters<typeof commandEntry<DocSession>>[4]) =>
    commandEntry(session, id, label, target, extra);

  return [
    fileMenu<DocSession>({
      // The list and its order are Google Docs' File › Download.
      downloads: [
        exportEntry("Microsoft Word (.docx)", "docx"),
        // The SDK writes a PDF through the print dialog, where the browser saves the pages as a file.
        { id: "file.download.pdf", label: "PDF Document (.pdf)", reason: "unsupported", run: commandRun(session, commands.print) },
        noExport("OpenDocument Format (.odt)", "odt"),
        { id: "file.download.txt", label: "Plain Text (.txt)", run: ({ app }) => app.saveAs(new Blob([plainText(session)], { type: "text/plain" }), "txt") },
        noExport("Rich Text Format (.rtf)", "rtf"),
        noExport("Web Page (.html, zipped)", "html"),
        noExport("EPUB Publication (.epub)", "epub"),
        noExport("Markdown (.md)", "md"),
      ],
      extras: [command("file.page-setup", "Page setup", commands.pageSetup, needsPages)],
      print: commandRun(session, commands.print),
    }),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<DocSession>(),
      "separator",
      command("edit.cut", "Cut", DocCutCommand, { shortcut: "Mod+X" }),
      command("edit.copy", "Copy", DocCopyCommand, { shortcut: "Mod+C" }),
      command("edit.paste", "Paste", DocPasteCommand, { shortcut: "Mod+V" }),
      unavailable("edit.paste-plain", "Paste without formatting", "unsupported", "Mod+Shift+V"),
      "separator",
      command("edit.select-all", "Select all", DocSelectAllCommand, { shortcut: "Mod+A" }),
      command("edit.delete", "Delete", DeleteLeftCommand),
      "separator",
      findReplace(session),
    ] },
    { id: "view", label: "View", entries: [
      unavailable("view.mode", "Mode", "unsupported"),
      command("view.comments", "Comments", commands.commentPanel),
      "separator",
      unavailable("view.print-layout", "Show print layout", "unsupported"),
      unavailable("view.ruler", "Show ruler", "unsupported"),
      unavailable("view.non-printing", "Show non-printing characters", "unsupported", "Mod+Shift+P"),
      "separator",
      watermarkMenu(session),
      fullScreen<DocSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      command("insert.image", "Image", commands.image),
      driveImageEntry<DocSession>((session, part) => session.document.insertImage({ source: part, imageSourceType: session.api.Enum.ImageSourceType.UUID })),
      { id: "insert.table", label: "Table", children: [2, 3, 4, 5].map((size) =>
        ({ ...command(`insert.table.${size}`, `${size} × ${size}`, CreateDocTableCommand, { params: { rowCount: size, colCount: size } }), literal: true })) },
      // Univer's block types stand in for Google's building blocks.
      { id: "insert.blocks", label: "Building blocks", children: [
        command("insert.blocks.callout", "Callout", commands.callout),
        command("insert.blocks.code", "Code block", commands.code),
        command("insert.blocks.quote", "Quote", commands.quote),
      ] },
      { id: "insert.controls", label: "Content controls", children: controls.map(({ kind, label }) =>
        command(`insert.controls.${kind}`, label, commands.control, { params: { kind } })) },
      command("insert.link", "Link", commands.link, { shortcut: "Mod+K" }),
      // Google's drawing editor has no counterpart; the SDK's shapes cover the same need.
      { id: "insert.drawing", label: "Drawing", children: shapes.map(({ type, label }) =>
        command(`insert.drawing.${type}`, label, commands.shape, { params: { value: type } })) },
      command("insert.chart", "Chart", commands.chart),
      command("insert.equation", "Equation", commands.equation),
      command("insert.formula", "Formula", commands.formula),
      "separator",
      command("insert.line", "Horizontal line", HorizontalLineCommand),
      { id: "insert.break", label: "Break", children: [
        { ...unavailable<Context>("insert.break.page", "Page break", "unsupported", "Mod+Enter"), ...needsPages },
        command("insert.break.column", "Column break", commands.columnBreak, needsPages),
        command("insert.break.next-page", "Section break (next page)", commands.sectionBreak, { params: { sectionType: SectionType.NEXT_PAGE }, ...needsPages }),
        command("insert.break.continuous", "Section break (continuous)", commands.sectionBreak, { params: { sectionType: SectionType.CONTINUOUS }, ...needsPages }),
      ] },
      unavailable("insert.bookmark", "Bookmark", "unsupported"),
      { id: "insert.page-elements", label: "Page elements", children: [
        command("insert.page-elements.header", "Header", commands.headerFooter, { params: { editArea: DocumentEditArea.HEADER }, ...needsPages }),
        command("insert.page-elements.footer", "Footer", commands.headerFooter, { params: { editArea: DocumentEditArea.FOOTER }, ...needsPages }),
        { ...unavailable<Context>("insert.page-elements.number", "Page number", "unsupported"), ...needsPages },
      ] },
      command("insert.toc", "Table of contents", commands.tableOfContents, { params: { mode: "automatic" }, ...needsPages }),
      command("insert.footnote", "Footnote", commands.footnote, { shortcut: "Mod+Alt+F", ...needsPages }),
      command("insert.endnote", "Endnote", commands.endnote, needsPages),
      "separator",
      command("insert.comment", "Comment", commands.comment, { shortcut: "Mod+Alt+M" }),
    ] },
    { id: "format", label: "Format", entries: [
      { id: "format.text", label: "Text", children: [
        command("format.text.bold", "Bold", SetInlineFormatBoldCommand, { shortcut: "Mod+B" }),
        command("format.text.italic", "Italic", SetInlineFormatItalicCommand, { shortcut: "Mod+I" }),
        command("format.text.underline", "Underline", SetInlineFormatUnderlineCommand, { shortcut: "Mod+U" }),
        command("format.text.strikethrough", "Strikethrough", SetInlineFormatStrikethroughCommand, { shortcut: "Mod+Shift+X" }),
        command("format.text.superscript", "Superscript", SetInlineFormatSuperscriptCommand, { shortcut: "Mod+." }),
        command("format.text.subscript", "Subscript", SetInlineFormatSubscriptCommand, { shortcut: "Mod+," }),
      ] },
      { id: "format.styles", label: "Paragraph styles", children: styles.map(({ value, label }) =>
        command(`format.styles.${value}`, label, SetParagraphNamedStyleCommand, { params: { value: Number(value) } })) },
      { id: "format.align", label: "Align & indent", children: [
        command("format.align.left", "Left", AlignLeftCommand, { shortcut: "Mod+Shift+L" }),
        command("format.align.center", "Center", AlignCenterCommand, { shortcut: "Mod+Shift+E" }),
        command("format.align.right", "Right", AlignRightCommand, { shortcut: "Mod+Shift+R" }),
        command("format.align.justify", "Justified", AlignJustifyCommand, { shortcut: "Mod+Shift+J" }),
        "separator",
        // The SDK changes the nesting level of list items; plain paragraphs are indented from the paragraph panel.
        command("format.align.indent", "Increase indent", commands.indent, { shortcut: "Mod+]", params: { type: 1 } }),
        command("format.align.outdent", "Decrease indent", commands.indent, { shortcut: "Mod+[", params: { type: -1 } }),
      ] },
      command("format.spacing", "Line & paragraph spacing", commands.paragraph),
      { id: "format.columns", label: "Columns", children: [
        command("format.columns.2", "Two columns", commands.columns, { params: { columnCount: 2 }, ...needsPageless }),
        command("format.columns.3", "Three columns", commands.columns, { params: { columnCount: 3 }, ...needsPageless }),
        "separator",
        command("format.columns.more", "More options", commands.section, needsPages),
      ] },
      { id: "format.lists", label: "Bullets & numbering", children: [
        command("format.lists.ordered", "Numbered list", OrderListCommand, { shortcut: "Mod+Shift+7" }),
        command("format.lists.bullet", "Bulleted list", BulletListCommand, { shortcut: "Mod+Shift+8" }),
        command("format.lists.check", "Checklist", CheckListCommand, { shortcut: "Mod+Shift+9" }),
      ] },
      "separator",
      command("format.headers", "Headers & footers", commands.headerFooter, { params: { editArea: DocumentEditArea.HEADER }, ...needsPages }),
      { ...unavailable<Context>("format.page-numbers", "Page numbers", "unsupported"), ...needsPages },
      command("format.orientation", "Page orientation", commands.pageSetup, needsPages),
      "separator",
      { id: "format.table", label: "Table", children: [
        command("format.table.row-above", "Insert row above", DocTableInsertRowAboveCommand),
        command("format.table.row-below", "Insert row below", DocTableInsertRowBellowCommand),
        command("format.table.column-left", "Insert column left", DocTableInsertColumnLeftCommand),
        command("format.table.column-right", "Insert column right", DocTableInsertColumnRightCommand),
        "separator",
        command("format.table.delete-row", "Delete row", DocTableDeleteRowsCommand),
        command("format.table.delete-column", "Delete column", DocTableDeleteColumnsCommand),
        command("format.table.delete", "Delete table", DocTableDeleteTableCommand),
      ] },
      command("format.image", "Image", commands.imageOptions, { params: { value: "open" } }),
      unavailable("format.borders", "Borders & lines", "unsupported"),
      "separator",
      command("format.clear", "Clear formatting", commands.clearFormatting, { shortcut: "Mod+\\" }),
    ] },
    { id: "tools", label: "Tools", entries: [
      unavailable("tools.spelling", "Spelling and grammar", "unsupported"),
      { id: "tools.word-count", label: "Word count", shortcut: "Mod+Shift+C", run: wordCount },
      "separator",
      translateEntry("doc", "Translate document"),
      // A paragraph is protected from its own menu, an object from its toolbar (PP1).
      command("tools.protect.doc", "Protect sections", commands.protection),
      ...(hasDecisionEvidencePicker() ? [{
        id: "tools.use-as-evidence.paragraph",
        label: "Use paragraph as evidence…",
        phone: true,
        blocked: ({ session: currentSession }: Context) => currentSession.agent ? "agent" as const : false,
        run: async ({ session: currentSession, file }: Context) => {
          const active = currentSession.activeParagraph();
          const account = await readAccountSession().catch(() => undefined);
          const workspace = account?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
          const pinnedRevision = await resolvePinnedFileRevision(file.id, String(contentRevision(file)));
          return openDecisionEvidencePicker(
            buildDocParagraphEvidenceTarget({
              workspace,
              fileId: file.id,
              fileName: file.name,
              start: active?.start ?? 0,
              segmentId: active?.segmentId,
              text: active?.text,
              prefix: active?.prefix,
              suffix: active?.suffix,
              revision: pinnedRevision,
            }),
          );
        },
      }] : []),
      unavailable("tools.notifications", "Notification settings", "server"),
      unavailable("tools.accessibility", "Accessibility", "unsupported"),
    ] },
    helpMenu(session),
  ];
}

// The order and the entries follow the Google Docs toolbar: one Align button for the four alignments, and
// Strikethrough in the Format menu only. Spelling and grammar check is not there: the SDK has none.
export function toolbar(session: DocSession): ToolEntry<Context>[] {
  const run = (target: CommandRef, params?: object) => commandRun(session, target, params);
  return [
    ...historyTools<DocSession>(),
    { type: "button", id: "tool.print", label: "Print", icon: Printer, run: run(commands.print) },
    { type: "button", id: "tool.paint-format", label: "Paint format", icon: PaintRoller, run: run(commands.paintFormat) },
    zoomTool<DocSession>(),
    "separator",
    { type: "select", id: "tool.style", label: "Paragraph style", placeholder: "Paragraph", options: styles, width: 80,
      value: ({ format }) => (format.paragraphStyle === undefined ? undefined : String(format.paragraphStyle)),
      run: (context, value) => execute(SetParagraphNamedStyleCommand, { value: Number(value) })(context) },
    "separator",
    { type: "select", id: "tool.font", label: "Font family", placeholder: "Font", options: fontOptions, width: 55,
      value: ({ format }) => format.font,
      run: (context, value) => execute(SetInlineFormatFontFamilyCommand, { value })(context) },
    "separator",
    { type: "stepper", id: "tool.size", label: "Font size", decrease: "Decrease font size", increase: "Increase font size", min: 1, max: 400,
      value: ({ format }) => format.size, run: (context, value) => execute(SetInlineFormatFontSizeCommand, { value })(context) },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, active: ({ format }) => Boolean(format.bold), run: execute(SetInlineFormatBoldCommand) },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, active: ({ format }) => Boolean(format.italic), run: execute(SetInlineFormatItalicCommand) },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, active: ({ format }) => Boolean(format.underline), run: execute(SetInlineFormatUnderlineCommand) },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline,
      run: (context, value) => execute(SetInlineFormatTextColorCommand, { value })(context),
      reset: { label: "Reset", run: execute(ResetInlineFormatTextColorCommand) } },
    { type: "color", id: "tool.highlight", label: "Highlight color", icon: Highlighter,
      run: (context, value) => execute(SetInlineFormatTextBackgroundColorCommand, { value })(context),
      reset: { label: "None", run: execute(ResetInlineFormatTextBackgroundColorCommand) } },
    "separator",
    { type: "button", id: "tool.link", label: "Insert link", icon: Link, run: run(commands.link) },
    { type: "button", id: "tool.comment", label: "Insert comment", icon: MessageSquarePlus, run: run(commands.comment) },
    { type: "button", id: "tool.image", label: "Insert image", icon: ImagePlus, run: run(commands.image) },
    "separator",
    { type: "menu", id: "tool.align", label: "Align", icon: AlignLeft, arrow: true, entries: [
      { id: "tool.align.left", label: "Left", icon: AlignLeft, run: execute(AlignLeftCommand) },
      { id: "tool.align.center", label: "Center", icon: AlignCenter, run: execute(AlignCenterCommand) },
      { id: "tool.align.right", label: "Right", icon: AlignRight, run: execute(AlignRightCommand) },
      { id: "tool.align.justify", label: "Justified", icon: AlignJustify, run: execute(AlignJustifyCommand) },
    ] },
    { type: "button", id: "tool.spacing", label: "Line & paragraph spacing", icon: UnfoldVertical, run: run(commands.paragraph) },
    { type: "button", id: "tool.list.check", label: "Checklist", icon: ListChecks, run: execute(CheckListCommand) },
    { type: "menu", id: "tool.list.bullet", label: "Bulleted list", icon: List, primary: execute(BulletListCommand),
      entries: bullets.map(([value, label]) => ({ id: `tool.list.bullet.${value}`, label, run: execute(BulletListCommand, { value }) })) },
    { type: "menu", id: "tool.list.ordered", label: "Numbered list", icon: ListOrdered, primary: execute(OrderListCommand),
      entries: numberings.map(([value, label]) => ({ id: `tool.list.ordered.${value}`, label, literal: true, run: execute(OrderListCommand, { value }) })) },
    { type: "button", id: "tool.outdent", label: "Decrease indent", icon: IndentDecrease, run: run(commands.indent, { type: -1 }) },
    { type: "button", id: "tool.indent", label: "Increase indent", icon: IndentIncrease, run: run(commands.indent, { type: 1 }) },
    { type: "button", id: "tool.clear", label: "Clear formatting", icon: RemoveFormatting, run: run(commands.clearFormatting) },
  ];
}
