import { createElement } from "react";
import { session as readAccountSession } from "@open-workspace/client-core/account";
import {
  hasDecisionEvidencePicker,
  openDecisionEvidencePicker,
} from "@open-workspace/client-core/decision-evidence-menu";
import { can } from "@open-workspace/client-core/model";
import { sharingHere } from "@open-workspace/client-core/storage";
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
  CreateDocTableCommand, DeleteLeftCommand, DocCopyCommand, DocCutCommand,
  DocPasteCommand, DocSelectAllCommand, DocTableDeleteColumnsCommand, DocTableDeleteRowsCommand,
  DocTableDeleteTableCommand, DocTableInsertColumnLeftCommand, DocTableInsertColumnRightCommand,
  DocTableInsertRowAboveCommand, DocTableInsertRowBellowCommand, HorizontalLineCommand,
  OrderListCommand, ResetInlineFormatTextBackgroundColorCommand, ResetInlineFormatTextColorCommand,
  SetInlineFormatBoldCommand, SetInlineFormatFontFamilyCommand, SetInlineFormatFontSizeCommand,
  SetInlineFormatItalicCommand, SetInlineFormatStrikethroughCommand, SetInlineFormatSubscriptCommand,
  SetInlineFormatSuperscriptCommand, SetInlineFormatTextBackgroundColorCommand, SetInlineFormatTextColorCommand,
  SetInlineFormatUnderlineCommand, SetParagraphNamedStyleCommand,
} from "@univerjs/docs-ui";
import { DocumentEditArea } from "@univerjs/engine-render";
import type { MenuEntry, MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import type { DocSession } from "./doc";
import type { EditorContext } from "./session";
import { ShapeGallery } from "./ShapeGallery";
import { TableGridPicker } from "./TableGridPicker";
import { createWordCountDialog } from "./WordCountDialog";
import {
  accessibilityEntry, commandEntry, driveImageEntry, exportEntry, noExport, notificationSettingsEntry, commandRun,
  fileMenu, findReplace, fontOptions, fullScreen, helpMenu, historyTools, unavailable,
  undoRedo, watermarkMenu, zoomTool, type CommandRef,
} from "./shared";

// The menu structure, order and shortcuts follow Google Docs as captured on 2026-11-19.
// docs/ui/menus/docs.md records the decision for every entry.
// Commands of feature plugins are referenced by ID: several packages do not export them.

type Context = EditorContext<DocSession>;

// The SDK's list presets, with their exact level 0/1/2 markers from `PRESET_LIST_TYPE` for Google Docs' 3x2 visual grid.
const bullets: readonly { value: PresetListType; label: string; preview: readonly [string, string, string] }[] = [
  { value: PresetListType.BULLET_LIST, label: "Filled circles", preview: ["●", "○", "■"] },
  { value: PresetListType.BULLET_LIST_1, label: "Diamonds and arrows", preview: ["❖", "➢", "■"] },
  { value: PresetListType.BULLET_LIST_2, label: "Check marks", preview: ["✔", "●", "◆"] },
  { value: PresetListType.BULLET_LIST_3, label: "Squares and diamonds", preview: ["■", "◆", "○"] },
  { value: PresetListType.BULLET_LIST_4, label: "Stars", preview: ["✦", "○", "■"] },
  { value: PresetListType.BULLET_LIST_5, label: "Arrows", preview: ["➢", "○", "◆"] },
];
const numberings: readonly { value: PresetListType; label: string; preview: readonly [string, string, string] }[] = [
  { value: PresetListType.ORDER_LIST, label: "1., a., i.", preview: ["1.", "a.", "i."] },
  { value: PresetListType.ORDER_LIST_1, label: "1), a), i)", preview: ["1)", "a)", "i)"] },
  { value: PresetListType.ORDER_LIST_2, label: "1., 1.1., 1.1.1.", preview: ["1.", "1.1.", "1.1.1."] },
  { value: PresetListType.ORDER_LIST_3, label: "A., a., i.", preview: ["A.", "a.", "i."] },
  { value: PresetListType.ORDER_LIST_4, label: "A., 1., i.", preview: ["A.", "1.", "i."] },
  { value: PresetListType.ORDER_LIST_5, label: "01., a., i.", preview: ["01.", "a.", "i."] },
];
const styles = [
  { value: String(NamedStyleType.NORMAL_TEXT), label: "Normal text", shortcut: "Mod+Alt+0", style: { fontSize: "14px", fontWeight: 400 } },
  { value: String(NamedStyleType.TITLE), label: "Title", style: { fontSize: "22px", fontWeight: 400, lineHeight: "28px" } },
  { value: String(NamedStyleType.SUBTITLE), label: "Subtitle", style: { fontSize: "14px", fontWeight: 400, color: "var(--ow-color-on-surface-variant)" } },
  { value: String(NamedStyleType.HEADING_1), label: "Heading 1", shortcut: "Mod+Alt+1", style: { fontSize: "19px", fontWeight: 400, lineHeight: "24px" } },
  { value: String(NamedStyleType.HEADING_2), label: "Heading 2", shortcut: "Mod+Alt+2", style: { fontSize: "16px", fontWeight: 500, lineHeight: "22px" } },
  { value: String(NamedStyleType.HEADING_3), label: "Heading 3", shortcut: "Mod+Alt+3", style: { fontSize: "14px", fontWeight: 500, color: "var(--ow-color-on-surface-variant)" } },
  { value: String(NamedStyleType.HEADING_4), label: "Heading 4", shortcut: "Mod+Alt+4", style: { fontSize: "13px", fontWeight: 500, color: "var(--ow-color-on-surface-variant)" } },
  { value: String(NamedStyleType.HEADING_5), label: "Heading 5", shortcut: "Mod+Alt+5", style: { fontSize: "12px", fontWeight: 500, color: "var(--ow-color-on-surface-variant)" } },
];
const lineSpacings = [
  { id: "single", label: "Single", value: 1 },
  { id: "1.15", label: "1.15", literal: true, value: 1.15 },
  { id: "1.5", label: "1.5", literal: true, value: 1.5 },
  { id: "double", label: "Double", value: 2 },
] as const;
const alignIcons = {
  left: AlignLeft,
  center: AlignCenter,
  right: AlignRight,
  justify: AlignJustify,
} as const;
const sameSpacing = (current: number | undefined, target: number) => current !== undefined && Math.abs(current - target) < 0.02;
// Content controls of the SDK, disabled until the SDK provides full inline editing support.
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
  sectionBreak: "docs.operation.insert-section-break",
  columnBreak: "docs.operation.insert-column-break",
  headerFooter: "doc.command.open-header-footer-panel",
  headerFooterField: "doc.command.insert-header-footer-field",
  pasteSpecial: "doc.command.paste-special",
  paragraphSetting: "doc-paragraph-setting.command",
  tableOfContents: "doc.operation.insert-table-of-contents",
  tableOfContentsDialog: "doc.operation.open-table-of-contents-dialog",
  referenceDialog: "docs.operation.open-reference-dialog",
  bibliography: "docs.operation.insert-bibliography",
  updateReference: "docs.operation.update-reference",
  footnote: "docs.operation.insert-footnote",
  endnote: "docs.operation.insert-endnote",
  callout: "docs-callout.command.insert",
  code: "docs-code.command.insert",
  quote: "docs-quote.command.insert",
  columns: "doc.command.menu-insert-column-group",
  comment: "docs.operation.start-add-comment",
  commentPanel: "docs.operation.toggle-comment-panel",
  paragraph: "sidebar.operation.doc-paragraph-setting-panel",
  section: "sidebar.operation.doc-section-setting-panel",
  indent: "doc.command.change-list-nesting-level",
} as const;

const execute = (command: { id: string }, params?: object) => ({ session }: Context) => session.commands.execute(command.id, params);
// Univer offers page features (notes, breaks, headers, references) only with pages, and column blocks only without them.
const needsPages = { blocked: ({ session }: Context) => session.pageless() && "pages" as const };
const needsPageless = { blocked: ({ session }: Context) => !session.pageless() && "pageless" as const };
const needsTable = { blocked: ({ session }: Context) => !session.inTable() && "selection" as const };

/** The document as text: one line per paragraph, without the control characters that mark tables and embedded objects. */
function plainText(session: DocSession) {
  return (session.document.getBody().dataStream ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, "").trimEnd() + "\n";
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
  const canPageNumbers = session.commands.has(commands.headerFooter) && session.commands.has(commands.headerFooterField);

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
      command("edit.paste-plain", "Paste without formatting", commands.pasteSpecial, { shortcut: "Mod+Shift+V", params: { value: "text" } }),
      "separator",
      command("edit.select-all", "Select all", DocSelectAllCommand, { shortcut: "Mod+A", params: { wholeDocument: true } }),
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
      { id: "insert.image", label: "Image", children: [
        command("insert.image.upload", "Upload from computer", commands.image),
        driveImageEntry<DocSession>((current, part) => current.document.insertImage({ source: part, imageSourceType: current.api.Enum.ImageSourceType.UUID })),
      ] },
      {
        id: "insert.table", label: "Table", reason: "plugin",
        panel: session.commands.has(CreateDocTableCommand.id)
          ? ({ session: current }, close) => createElement(TableGridPicker, {
            onClose: close,
            onSelect: (rowCount, colCount) => void current.commands.execute(CreateDocTableCommand.id, { rowCount, colCount }),
          })
          : undefined,
      },
      // Univer's block types stand in for Google's building blocks.
      { id: "insert.blocks", label: "Building blocks", children: [
        command("insert.blocks.callout", "Callout", commands.callout),
        command("insert.blocks.code", "Code block", commands.code),
        command("insert.blocks.quote", "Quote", commands.quote),
      ] },
      { id: "insert.controls", label: "Content controls", reason: "unsupported", children: controls.map(({ kind, label }) =>
        unavailable<Context>(`insert.controls.${kind}`, label, "unsupported")) },
      command("insert.link", "Link", commands.link, { shortcut: "Mod+K" }),
      // Univer's categorized shape gallery covers Google Docs' drawing insertion.
      {
        id: "insert.drawing", label: "Drawing", reason: "plugin",
        panel: session.commands.has(commands.shape)
          ? ({ session: current }, close) => createElement(ShapeGallery, {
            injector: current.injector,
            onClose: close,
            onSelect: (shape) => void current.commands.execute(commands.shape, {
              value: shape.type,
              enhanceParams: {
                endArrow: shape.endArrow,
                startArrow: shape.startArrow,
                horizontal: shape.horizontal,
                vertical: shape.vertical,
              },
            }),
          })
          : undefined,
      },
      command("insert.chart", "Chart", commands.chart),
      command("insert.equation", "Equation", commands.equation),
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
        { id: "insert.page-elements.toc", label: "Table of contents", ...needsPages, children: [
          command("insert.page-elements.toc.auto", "Automatic table of contents", commands.tableOfContents, { params: { mode: "automatic" }, ...needsPages }),
          command("insert.page-elements.toc.custom", "Custom table of contents…", commands.tableOfContentsDialog, needsPages),
        ] },
        command("insert.page-elements.header", "Header", commands.headerFooter, { params: { editArea: DocumentEditArea.HEADER }, ...needsPages }),
        command("insert.page-elements.footer", "Footer", commands.headerFooter, { params: { editArea: DocumentEditArea.FOOTER }, ...needsPages }),
        command("insert.page-elements.caption", "Inline caption", commands.referenceDialog, { params: { kind: "caption" }, ...needsPages }),
        command("insert.page-elements.cross-reference", "Cross-reference", commands.referenceDialog, { params: { kind: "crossReference" }, ...needsPages }),
        command("insert.page-elements.table-of-captions", "Table of captions", commands.referenceDialog, { params: { kind: "figures" }, ...needsPages }),
        { ...unavailable<Context>("insert.page-elements.watermark", "Watermark", "unsupported"), ...needsPages },
        { id: "insert.page-elements.number", label: "Page numbers", reason: "plugin", ...needsPages, children: [
          {
            id: "insert.page-elements.number.header", label: "Top of page (header)", reason: "plugin", ...needsPages,
            run: canPageNumbers ? ({ session: current }) => current.insertPageNumber(DocumentEditArea.HEADER) : undefined,
          },
          {
            id: "insert.page-elements.number.footer", label: "Bottom of page (footer)", reason: "plugin", ...needsPages,
            run: canPageNumbers ? ({ session: current }) => current.insertPageNumber(DocumentEditArea.FOOTER) : undefined,
          },
        ] },
        command("insert.page-elements.footnote", "Footnote", commands.footnote, { shortcut: "Mod+Alt+F", ...needsPages }),
        command("insert.page-elements.endnote", "Endnote", commands.endnote, needsPages),
      ] },
      "separator",
      command("insert.comment", "Comment", commands.comment, { shortcut: "Mod+Alt+M" }),
    ] },
    { id: "format", label: "Format", entries: [
      { id: "format.text", label: "Text", children: [
        command("format.text.bold", "Bold", SetInlineFormatBoldCommand, { shortcut: "Mod+B", checked: ({ format }) => Boolean(format.bold) }),
        command("format.text.italic", "Italic", SetInlineFormatItalicCommand, { shortcut: "Mod+I", checked: ({ format }) => Boolean(format.italic) }),
        command("format.text.underline", "Underline", SetInlineFormatUnderlineCommand, { shortcut: "Mod+U", checked: ({ format }) => Boolean(format.underline) }),
        command("format.text.strikethrough", "Strikethrough", SetInlineFormatStrikethroughCommand, { shortcut: "Mod+Shift+X", checked: ({ format }) => Boolean(format.strikethrough) }),
        command("format.text.superscript", "Superscript", SetInlineFormatSuperscriptCommand, { shortcut: "Mod+.", checked: ({ format }) => Boolean(format.superscript) }),
        command("format.text.subscript", "Subscript", SetInlineFormatSubscriptCommand, { shortcut: "Mod+,", checked: ({ format }) => Boolean(format.subscript) }),
        "separator",
        { id: "format.text.size", label: "Size", children: [
          {
            id: "format.text.size.increase", label: "Increase font size", shortcut: "Mod+Shift+.", reason: "plugin",
            run: session.commands.has(SetInlineFormatFontSizeCommand.id) ? ({ session: current }) => current.stepFontSize(1) : undefined,
          },
          {
            id: "format.text.size.decrease", label: "Decrease font size", shortcut: "Mod+Shift+,", reason: "plugin",
            run: session.commands.has(SetInlineFormatFontSizeCommand.id) ? ({ session: current }) => current.stepFontSize(-1) : undefined,
          },
        ] },
      ] },
      { id: "format.styles", label: "Paragraph styles", children: styles.map(({ value, label, shortcut }) =>
        command(`format.styles.${value}`, label, SetParagraphNamedStyleCommand, {
          params: { value: Number(value) },
          ...(shortcut ? { shortcut } : {}),
          checked: ({ format }) => format.paragraphStyle === Number(value),
        })) },
      { id: "format.align", label: "Align & indent", children: [
        command("format.align.left", "Left", AlignLeftCommand, { shortcut: "Mod+Shift+L", checked: ({ format }) => (format.align ?? "left") === "left" }),
        command("format.align.center", "Center", AlignCenterCommand, { shortcut: "Mod+Shift+E", checked: ({ format }) => format.align === "center" }),
        command("format.align.right", "Right", AlignRightCommand, { shortcut: "Mod+Shift+R", checked: ({ format }) => format.align === "right" }),
        command("format.align.justify", "Justified", AlignJustifyCommand, { shortcut: "Mod+Shift+J", checked: ({ format }) => format.align === "justify" }),
        "separator",
        {
          id: "format.align.indent", label: "Increase indent", shortcut: "Mod+]", reason: "plugin",
          run: session.commands.has(commands.indent) || session.commands.has(commands.paragraphSetting)
            ? ({ session: current }) => current.indent(1) : undefined,
        },
        {
          id: "format.align.outdent", label: "Decrease indent", shortcut: "Mod+[", reason: "plugin",
          run: session.commands.has(commands.indent) || session.commands.has(commands.paragraphSetting)
            ? ({ session: current }) => current.indent(-1) : undefined,
        },
        "separator",
        command("format.align.options", "Indentation options", commands.paragraph),
      ] },
      { id: "format.spacing", label: "Line & paragraph spacing", children: [
        ...lineSpacings.map((item) => ({
          id: `format.spacing.${item.id}`, label: item.label, ...("literal" in item ? { literal: true } : {}), reason: "plugin" as const,
          checked: ({ format }: Context) => sameSpacing(format.lineSpacing, item.value),
          run: session.commands.has(commands.paragraphSetting) ? ({ session: current }: Context) => current.setLineSpacing(item.value) : undefined,
        })),
        "separator",
        {
          id: "format.spacing.before", label: "Add space before paragraph", reason: "plugin",
          labelFor: ({ format }) => (format.spaceAbove ?? 0) > 0
            ? { key: "remove", label: "Remove space before paragraph" }
            : { key: "add", label: "Add space before paragraph" },
          run: session.commands.has(commands.paragraphSetting) ? ({ session: current }) => current.toggleParagraphSpace("above") : undefined,
        },
        {
          id: "format.spacing.after", label: "Add space after paragraph", reason: "plugin",
          labelFor: ({ format }) => (format.spaceBelow ?? 0) > 0
            ? { key: "remove", label: "Remove space after paragraph" }
            : { key: "add", label: "Add space after paragraph" },
          run: session.commands.has(commands.paragraphSetting) ? ({ session: current }) => current.toggleParagraphSpace("below") : undefined,
        },
        "separator",
        command("format.spacing.custom", "Custom spacing", commands.paragraph),
      ] },
      { id: "format.columns", label: "Columns", children: [
        command("format.columns.2", "Two columns", commands.columns, { params: { columnCount: 2 }, ...needsPageless }),
        command("format.columns.3", "Three columns", commands.columns, { params: { columnCount: 3 }, ...needsPageless }),
        "separator",
        command("format.columns.more", "More options", commands.section, needsPages),
      ] },
      { id: "format.lists", label: "Bullets & numbering", children: [
        {
          id: "format.lists.ordered", label: "Numbered list", shortcut: "Mod+Shift+7", layout: "grid",
          run: session.commands.has(OrderListCommand.id) ? execute(OrderListCommand) : undefined,
          children: numberings.map(({ value, label, preview }) => ({
            ...command(`format.lists.ordered.${value}`, label, OrderListCommand, {
              params: { value },
              checked: ({ format }) => format.listType === value,
            }),
            literal: true,
            preview,
          })),
        },
        {
          id: "format.lists.bullet", label: "Bulleted list", shortcut: "Mod+Shift+8", layout: "grid",
          run: session.commands.has(BulletListCommand.id) ? execute(BulletListCommand) : undefined,
          children: bullets.map(({ value, label, preview }) => ({
            ...command(`format.lists.bullet.${value}`, label, BulletListCommand, {
              params: { value },
              checked: ({ format }) => format.listType === value,
            }),
            preview,
          })),
        },
        command("format.lists.check", "Checklist", CheckListCommand, {
          shortcut: "Mod+Shift+9",
          checked: ({ format }) => Boolean(format.listType?.startsWith("CHECK_LIST")),
        }),
      ] },
      "separator",
      command("format.headers", "Headers & footers", commands.headerFooter, { params: { editArea: DocumentEditArea.HEADER }, ...needsPages }),
      { id: "format.page-numbers", label: "Page numbers", reason: "plugin", ...needsPages, children: [
        {
          id: "format.page-numbers.header", label: "Top of page (header)", reason: "plugin", ...needsPages,
          run: canPageNumbers ? ({ session: current }) => current.insertPageNumber(DocumentEditArea.HEADER) : undefined,
        },
        {
          id: "format.page-numbers.footer", label: "Bottom of page (footer)", reason: "plugin", ...needsPages,
          run: canPageNumbers ? ({ session: current }) => current.insertPageNumber(DocumentEditArea.FOOTER) : undefined,
        },
      ] },
      command("format.orientation", "Page orientation", commands.pageSetup, needsPages),
      "separator",
      { id: "format.table", label: "Table", ...needsTable, children: [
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
      {
        id: "tools.spelling", label: "Spelling and grammar", phone: true,
        blocked: ({ file, server }) => !server || !sharingHere() ? "offline" : !can(file, "canEdit") && "access",
        run: ({ session: current }) => current.proofread.open(),
      },
      {
        id: "tools.word-count", label: "Word count", shortcut: "Mod+Shift+C",
        run: ({ app, session: current }) => app.openDialog(createWordCountDialog(current.wordCount)),
      },
      { id: "tools.citations", label: "Citations", ...needsPages, children: [
        command("tools.citations.insert", "Insert citation…", commands.referenceDialog, { params: { kind: "citation" }, ...needsPages }),
        command("tools.citations.sources", "Manage sources…", commands.referenceDialog, { params: { kind: "sources" }, ...needsPages }),
        command("tools.citations.bibliography", "Insert bibliography", commands.bibliography, needsPages),
        "separator",
        command("tools.citations.mark-index", "Mark index entry…", commands.referenceDialog, { params: { kind: "markIndex" }, ...needsPages }),
        command("tools.citations.index", "Insert index…", commands.referenceDialog, { params: { kind: "index" }, ...needsPages }),
        "separator",
        command("tools.citations.update", "Update references", commands.updateReference, needsPages),
      ] },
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
      notificationSettingsEntry<DocSession>(),
      accessibilityEntry<DocSession>(),
    ] },
    helpMenu(session),
  ];
}

// The order and the entries follow the Google Docs toolbar: one Align button for the four alignments, and
// Strikethrough in the Format menu only. Spelling and grammar check is in Tools › Spelling and grammar.
export function toolbar(session: DocSession): ToolEntry<Context>[] {
  const run = (target: CommandRef, params?: object) => commandRun(session, target, params);
  const canSpace = session.commands.has(commands.paragraphSetting);
  return [
    ...historyTools<DocSession>(),
    { type: "button", id: "tool.print", label: "Print", icon: Printer, shortcut: "Mod+P", run: run(commands.print) },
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
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, shortcut: "Mod+B", active: ({ format }) => Boolean(format.bold), run: execute(SetInlineFormatBoldCommand) },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, shortcut: "Mod+I", active: ({ format }) => Boolean(format.italic), run: execute(SetInlineFormatItalicCommand) },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, shortcut: "Mod+U", active: ({ format }) => Boolean(format.underline), run: execute(SetInlineFormatUnderlineCommand) },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline,
      value: ({ format }) => format.textColor,
      run: (context, value) => execute(SetInlineFormatTextColorCommand, { value })(context),
      reset: { label: "Reset", run: execute(ResetInlineFormatTextColorCommand) } },
    { type: "color", id: "tool.highlight", label: "Highlight color", icon: Highlighter,
      value: ({ format }) => format.highlightColor,
      run: (context, value) => execute(SetInlineFormatTextBackgroundColorCommand, { value })(context),
      reset: { label: "None", run: execute(ResetInlineFormatTextBackgroundColorCommand) } },
    "separator",
    { type: "button", id: "tool.link", label: "Insert link", icon: Link, shortcut: "Mod+K", run: run(commands.link) },
    { type: "button", id: "tool.comment", label: "Insert comment", icon: MessageSquarePlus, shortcut: "Mod+Alt+M", run: run(commands.comment) },
    { type: "button", id: "tool.image", label: "Insert image", icon: ImagePlus, run: run(commands.image) },
    "separator",
    { type: "menu", id: "tool.align", label: "Align", icon: AlignLeft, iconFor: ({ format }) => alignIcons[format.align ?? "left"], arrow: true, layout: "row", entries: [
      { id: "tool.align.left", label: "Left", shortcut: "Mod+Shift+L", icon: AlignLeft, checked: ({ format }) => (format.align ?? "left") === "left", run: execute(AlignLeftCommand) },
      { id: "tool.align.center", label: "Center", shortcut: "Mod+Shift+E", icon: AlignCenter, checked: ({ format }) => format.align === "center", run: execute(AlignCenterCommand) },
      { id: "tool.align.right", label: "Right", shortcut: "Mod+Shift+R", icon: AlignRight, checked: ({ format }) => format.align === "right", run: execute(AlignRightCommand) },
      { id: "tool.align.justify", label: "Justified", shortcut: "Mod+Shift+J", icon: AlignJustify, checked: ({ format }) => format.align === "justify", run: execute(AlignJustifyCommand) },
    ] },
    { type: "menu", id: "tool.spacing", label: "Line & paragraph spacing", icon: UnfoldVertical, entries: [
      ...(canSpace ? [
        ...lineSpacings.map((item) => ({
          id: `tool.spacing.${item.id}`, label: item.label, ...("literal" in item ? { literal: true } : {}),
          checked: ({ format }: Context) => sameSpacing(format.lineSpacing, item.value),
          run: ({ session: current }: Context) => current.setLineSpacing(item.value),
        })),
        "separator" as const,
        {
          id: "tool.spacing.before", label: "Add space before paragraph",
          labelFor: ({ format }: Context) => (format.spaceAbove ?? 0) > 0
            ? { key: "remove", label: "Remove space before paragraph" }
            : { key: "add", label: "Add space before paragraph" },
          run: ({ session: current }: Context) => current.toggleParagraphSpace("above"),
        },
        {
          id: "tool.spacing.after", label: "Add space after paragraph",
          labelFor: ({ format }: Context) => (format.spaceBelow ?? 0) > 0
            ? { key: "remove", label: "Remove space after paragraph" }
            : { key: "add", label: "Add space after paragraph" },
          run: ({ session: current }: Context) => current.toggleParagraphSpace("below"),
        },
        "separator" as const,
      ] : []),
      { id: "tool.spacing.custom", label: "Custom spacing", run: ({ session: current }) => current.commands.execute(commands.paragraph) },
    ] },
    { type: "button", id: "tool.list.check", label: "Checklist", icon: ListChecks, shortcut: "Mod+Shift+9",
      active: ({ format }) => Boolean(format.listType?.startsWith("CHECK_LIST")), run: execute(CheckListCommand) },
    { type: "menu", id: "tool.list.bullet", label: "Bulleted list", icon: List, shortcut: "Mod+Shift+8", layout: "grid",
      active: ({ format }) => Boolean(format.listType?.startsWith("BULLET_LIST")),
      primary: execute(BulletListCommand),
      entries: bullets.map(({ value, label, preview }) => ({
        id: `tool.list.bullet.${value}`, label, preview,
        checked: ({ format }) => format.listType === value,
        run: execute(BulletListCommand, { value }),
      })) },
    { type: "menu", id: "tool.list.ordered", label: "Numbered list", icon: ListOrdered, shortcut: "Mod+Shift+7", layout: "grid",
      active: ({ format }) => Boolean(format.listType?.startsWith("ORDER_LIST")),
      primary: execute(OrderListCommand),
      entries: numberings.map(({ value, label, preview }) => ({
        id: `tool.list.ordered.${value}`, label, literal: true, preview,
        checked: ({ format }) => format.listType === value,
        run: execute(OrderListCommand, { value }),
      })) },
    { type: "button", id: "tool.outdent", label: "Decrease indent", icon: IndentDecrease, shortcut: "Mod+[",
      run: session.commands.has(commands.indent) || canSpace ? ({ session: current }) => current.indent(-1) : undefined },
    { type: "button", id: "tool.indent", label: "Increase indent", icon: IndentIncrease, shortcut: "Mod+]",
      run: session.commands.has(commands.indent) || canSpace ? ({ session: current }) => current.indent(1) : undefined },
    { type: "button", id: "tool.clear", label: "Clear formatting", icon: RemoveFormatting, shortcut: "Mod+\\", run: run(commands.clearFormatting) },
  ];
}
