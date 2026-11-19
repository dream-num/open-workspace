import { AlignCenter, AlignJustify, AlignLeft, AlignRight, Baseline, Bold, Highlighter, Italic, List, ListChecks, ListOrdered, Strikethrough, Underline } from "lucide-react";
import { NamedStyleType } from "@univerjs/core";
import {
  AlignCenterCommand, AlignJustifyCommand, AlignLeftCommand, AlignRightCommand, BulletListCommand, CheckListCommand,
  CreateDocTableCommand, DeleteLeftCommand, DocCopyCommand, DocCutCommand, DocPasteCommand, DocSelectAllCommand,
  DocTableDeleteColumnsCommand, DocTableDeleteRowsCommand, DocTableDeleteTableCommand, DocTableInsertColumnLeftCommand,
  DocTableInsertColumnRightCommand, DocTableInsertRowAboveCommand, DocTableInsertRowBellowCommand, HorizontalLineCommand,
  OrderListCommand, ResetInlineFormatTextBackgroundColorCommand, ResetInlineFormatTextColorCommand, SetInlineFormatBoldCommand, SetInlineFormatFontFamilyCommand, SetInlineFormatFontSizeCommand,
  SetInlineFormatItalicCommand, SetInlineFormatStrikethroughCommand, SetInlineFormatSubscriptCommand,
  SetInlineFormatSuperscriptCommand, SetInlineFormatTextBackgroundColorCommand, SetInlineFormatTextColorCommand, SetInlineFormatUnderlineCommand,
  SetParagraphNamedStyleCommand, SwitchDocModeCommand,
} from "@univerjs/docs-ui";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { DocSession } from "./doc";
import type { EditorContext } from "./session";
import {
  commandEntry, fileMenu, fontOptions, fullScreen, helpMenu, historyTools, sizeOptions, unavailable,
  undoRedo, zoomTool,
} from "./shared";

// The menu structure, order and shortcuts follow Google Docs as captured on 2026-11-19.
// docs/menus/docs.md records the decision for every entry.

type Context = EditorContext<DocSession>;

const styles = [
  { value: String(NamedStyleType.NORMAL_TEXT), label: "Normal text" }, { value: String(NamedStyleType.TITLE), label: "Title" },
  { value: String(NamedStyleType.HEADING_1), label: "Heading 1" }, { value: String(NamedStyleType.HEADING_2), label: "Heading 2" },
  { value: String(NamedStyleType.HEADING_3), label: "Heading 3" },
];
const execute = (command: { id: string }, params?: object) => ({ session }: Context) => session.commands.execute(command.id, params);

export function menus(session: DocSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: { id: string }, extra?: Parameters<typeof commandEntry<DocSession>>[4]) =>
    commandEntry(session, id, label, target, extra);

  return [
    fileMenu<DocSession>([
      unavailable("file.download.docx", "Microsoft Word (.docx)", "server"),
      unavailable("file.download.pdf", "PDF (.pdf)", "server"),
    ]),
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
      unavailable("edit.find", "Find and replace", "plugin", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      unavailable("view.mode", "Mode", "unsupported"),
      unavailable("view.comments", "Comments", "server"),
      "separator",
      unavailable("view.print-layout", "Show print layout", "unsupported"),
      unavailable("view.ruler", "Show ruler", "unsupported"),
      unavailable("view.non-printing", "Show non-printing characters", "unsupported", "Mod+Shift+P"),
      "separator",
      fullScreen<DocSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      unavailable("insert.image", "Image", "plugin"),
      { id: "insert.table", label: "Table", children: [2, 3, 4, 5].map((size) =>
        command(`insert.table.${size}`, `${size} × ${size}`, CreateDocTableCommand, { params: { rowCount: size, colCount: size } })) },
      unavailable("insert.link", "Link", "plugin", "Mod+K"),
      unavailable("insert.drawing", "Drawing", "unsupported"),
      unavailable("insert.chart", "Chart", "plugin"),
      unavailable("insert.equation", "Equation", "plugin"),
      "separator",
      command("insert.line", "Horizontal line", HorizontalLineCommand),
      unavailable("insert.break", "Break", "unsupported"),
      unavailable("insert.bookmark", "Bookmark", "unsupported"),
      "separator",
      unavailable("insert.comment", "Comment", "server", "Mod+Alt+M"),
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
      ] },
      unavailable("format.spacing", "Line & paragraph spacing", "unsupported"),
      unavailable("format.columns", "Columns", "unsupported"),
      { id: "format.lists", label: "Bullets & numbering", children: [
        command("format.lists.ordered", "Numbered list", OrderListCommand, { shortcut: "Mod+Shift+7" }),
        command("format.lists.bullet", "Bulleted list", BulletListCommand, { shortcut: "Mod+Shift+8" }),
        command("format.lists.check", "Checklist", CheckListCommand, { shortcut: "Mod+Shift+9" }),
      ] },
      "separator",
      unavailable("format.headers", "Headers & footers", "unsupported"),
      unavailable("format.page-numbers", "Page numbers", "unsupported"),
      unavailable("format.orientation", "Page orientation", "unsupported"),
      command("format.pageless", "Switch to pageless format", SwitchDocModeCommand),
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
      unavailable("format.image", "Image", "plugin"),
      unavailable("format.borders", "Borders & lines", "unsupported"),
      "separator",
      unavailable("format.clear", "Clear formatting", "unsupported", "Mod+\\"),
    ] },
    { id: "tools", label: "Tools", entries: [
      unavailable("tools.spelling", "Spelling and grammar", "unsupported"),
      unavailable("tools.word-count", "Word count", "planned", "Mod+Shift+C"),
      "separator",
      unavailable("tools.notifications", "Notification settings", "server"),
      unavailable("tools.accessibility", "Accessibility", "unsupported"),
    ] },
    helpMenu<DocSession>(),
  ];
}

export function toolbar(): ToolEntry<Context>[] {
  return [
    ...historyTools<DocSession>(),
    "separator",
    zoomTool<DocSession>(),
    "separator",
    { type: "select", id: "tool.style", label: "Paragraph style", placeholder: "Paragraph", options: styles,
      run: (context, value) => execute(SetParagraphNamedStyleCommand, { value: Number(value) })(context) },
    "separator",
    { type: "select", id: "tool.font", label: "Font family", placeholder: "Font", options: fontOptions,
      run: (context, value) => execute(SetInlineFormatFontFamilyCommand, { value })(context) },
    "separator",
    { type: "select", id: "tool.size", label: "Font size", placeholder: "Size", options: sizeOptions,
      run: (context, value) => execute(SetInlineFormatFontSizeCommand, { value: Number(value) })(context) },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, run: execute(SetInlineFormatBoldCommand) },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, run: execute(SetInlineFormatItalicCommand) },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, run: execute(SetInlineFormatUnderlineCommand) },
    { type: "button", id: "tool.strikethrough", label: "Strikethrough", icon: Strikethrough, run: execute(SetInlineFormatStrikethroughCommand) },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline,
      run: (context, value) => execute(SetInlineFormatTextColorCommand, { value })(context),
      reset: { label: "Reset", run: execute(ResetInlineFormatTextColorCommand) } },
    { type: "color", id: "tool.highlight", label: "Highlight color", icon: Highlighter,
      run: (context, value) => execute(SetInlineFormatTextBackgroundColorCommand, { value })(context),
      reset: { label: "None", run: execute(ResetInlineFormatTextBackgroundColorCommand) } },
    "separator",
    { type: "button", id: "tool.align.left", label: "Align left", icon: AlignLeft, run: execute(AlignLeftCommand) },
    { type: "button", id: "tool.align.center", label: "Align center", icon: AlignCenter, run: execute(AlignCenterCommand) },
    { type: "button", id: "tool.align.right", label: "Align right", icon: AlignRight, run: execute(AlignRightCommand) },
    { type: "button", id: "tool.align.justify", label: "Align justify", icon: AlignJustify, run: execute(AlignJustifyCommand) },
    "separator",
    { type: "button", id: "tool.list.check", label: "Checklist", icon: ListChecks, run: execute(CheckListCommand) },
    { type: "button", id: "tool.list.bullet", label: "Bulleted list", icon: List, run: execute(BulletListCommand) },
    { type: "button", id: "tool.list.ordered", label: "Numbered list", icon: ListOrdered, run: execute(OrderListCommand) },
  ];
}
