import { AlignCenter, AlignLeft, AlignRight, Baseline, Bold, Grid2X2, Italic, Merge, PaintBucket, Strikethrough, Underline, WrapText } from "lucide-react";
import { BorderStyleTypes, BorderType, WrapStrategy } from "@univerjs/core";
import {
  ClearSelectionContentCommand, ClearSelectionFormatCommand, CutCommand, DeleteRangeMoveLeftConfirmCommand,
  DeleteRangeMoveUpConfirmCommand, InsertColAfterCommand, InsertColBeforeCommand,
  InsertRangeMoveDownConfirmCommand, InsertRangeMoveRightConfirmCommand, InsertRowAfterCommand, InsertRowBeforeCommand,
  InsertSheetCommand, RemoveColConfirmCommand, RemoveRowConfirmCommand, ResetBackgroundColorCommand, ResetTextColorCommand, SetSelectionFrozenCommand,
  SheetPasteFormatCommand, SheetPasteValueCommand, ToggleGridlinesCommand,
} from "@univerjs/preset-sheets-core";
import type { MenuAction, MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { EditorContext } from "./session";
import {
  commandEntry, fileMenu, fontOptions, fullScreen, helpMenu, historyTools, sizeOptions, unavailable,
  undoRedo, zoomMenu, zoomTool,
} from "./shared";
import type { SheetSession } from "./sheet";

// The menu structure, order and shortcuts follow Google Sheets as captured on 2026-11-19.
// docs/menus/sheets.md records the decision for every entry.

type Context = EditorContext<SheetSession>;
type Action = MenuAction<Context>;

const range = ({ session }: Context) => session.workbook.getActiveRange();
const sheet = ({ session }: Context) => session.workbook.getActiveSheet();

const numberFormats = [
  { id: "automatic", label: "Automatic", pattern: "General" },
  { id: "text", label: "Plain text", pattern: "@" },
  { id: "number", label: "Number", pattern: "#,##0.00" },
  { id: "percent", label: "Percent", pattern: "0.00%" },
  { id: "scientific", label: "Scientific", pattern: "0.00E+00" },
  { id: "currency", label: "Currency", pattern: "$#,##0.00" },
  { id: "date", label: "Date", pattern: "yyyy-mm-dd" },
  { id: "time", label: "Time", pattern: "hh:mm:ss" },
  { id: "datetime", label: "Date time", pattern: "yyyy-mm-dd hh:mm:ss" },
];
const functions = ["SUM", "AVERAGE", "COUNT", "MAX", "MIN"];
const borders = [
  { type: BorderType.ALL, label: "All borders" }, { type: BorderType.INSIDE, label: "Inner borders" },
  { type: BorderType.HORIZONTAL, label: "Horizontal borders" }, { type: BorderType.VERTICAL, label: "Vertical borders" },
  { type: BorderType.OUTSIDE, label: "Outer borders" }, { type: BorderType.LEFT, label: "Left border" },
  { type: BorderType.TOP, label: "Top border" }, { type: BorderType.RIGHT, label: "Right border" },
  { type: BorderType.BOTTOM, label: "Bottom border" }, { type: BorderType.NONE, label: "Clear borders" },
];

/**
 * Writes `=NAME(range)` into the active cell. Like the Σ button in Google Sheets, the range is the run
 * of numbers directly above the cell; with none, the function is inserted with empty arguments.
 */
const insertFunction = (name: string) => (context: Context) => {
  const active = range(context);
  if (!active) return false;
  const grid = sheet(context);
  const row = active.getRow();
  const column = active.getColumn();
  let start = row;
  while (start > 0 && typeof grid.getRange(start - 1, column).getValue() === "number") start--;
  const argument = start < row ? grid.getRange(start, column, row - start, 1).getA1Notation() : "";
  return active.setValue(`=${name}(${argument})`);
};

// Toggles read the format at the moment they run; `context.format` is from the last render and is only for display.
const current = ({ session }: Context) => session.selectionFormat?.() ?? {};
const toggles = {
  bold: (context: Context) => range(context)?.setFontWeight(current(context).bold ? "normal" : "bold") ?? false,
  italic: (context: Context) => range(context)?.setFontStyle(current(context).italic ? "normal" : "italic") ?? false,
  underline: (context: Context) => range(context)?.setFontLine(current(context).underline ? "none" : "underline") ?? false,
  strikethrough: (context: Context) => range(context)?.setFontLine(current(context).strikethrough ? "none" : "line-through") ?? false,
};
// The Facade names the right alignment "normal".
const align = (value: "left" | "center" | "right") => (context: Context) =>
  range(context)?.setHorizontalAlignment(value === "right" ? "normal" : value) ?? false;
const wrap = (strategy: WrapStrategy) => (context: Context) => range(context)?.setWrapStrategy(strategy) ?? false;
const freezeRows = (rows: number) => (context: Context) => sheet(context).setFrozenRows(rows);
const freezeColumns = (columns: number) => (context: Context) => sheet(context).setFrozenColumns(columns);

export function menus(session: SheetSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: { id: string }, extra?: Parameters<typeof commandEntry<SheetSession>>[4]) =>
    commandEntry(session, id, label, target, extra);

  const edit: MenuGroup<Context> = { id: "edit", label: "Edit", entries: [
    ...undoRedo<SheetSession>(),
    "separator",
    command("edit.cut", "Cut", CutCommand, { shortcut: "Mod+X" }),
    { id: "edit.copy", label: "Copy", shortcut: "Mod+C", run: ({ session }) => session.api.copy() },
    { id: "edit.paste", label: "Paste", shortcut: "Mod+V", run: ({ session }) => session.api.paste() },
    { id: "edit.paste-special", label: "Paste special", children: [
      command("edit.paste.values", "Values only", SheetPasteValueCommand, { shortcut: "Mod+Shift+V" }),
      command("edit.paste.format", "Format only", SheetPasteFormatCommand, { shortcut: "Mod+Alt+V" }),
    ] },
    "separator",
    { id: "edit.delete", label: "Delete", children: [
      command("edit.delete.values", "Values", ClearSelectionContentCommand),
      command("edit.delete.row", "Selected rows", RemoveRowConfirmCommand),
      command("edit.delete.column", "Selected columns", RemoveColConfirmCommand),
      command("edit.delete.shift-up", "Cells and shift up", DeleteRangeMoveUpConfirmCommand),
      command("edit.delete.shift-left", "Cells and shift left", DeleteRangeMoveLeftConfirmCommand),
      unavailable("edit.delete.notes", "Notes", "plugin"),
    ] },
    "separator",
    unavailable("edit.find", "Find and replace", "plugin", "Mod+Shift+H"),
  ] };

  const view: MenuGroup<Context> = { id: "view", label: "View", entries: [
    { id: "view.show", label: "Show", children: [
      unavailable("view.show.formula-bar", "Formula bar", "unsupported"),
      command("view.show.gridlines", "Gridlines", ToggleGridlinesCommand, { checked: (context) => !sheet(context).hasHiddenGridLines() }),
      unavailable("view.show.formulas", "Formulas", "unsupported", "Mod+`"),
      unavailable("view.show.protected", "Protected ranges", "plugin"),
    ] },
    { id: "view.freeze", label: "Freeze", children: [
      { id: "view.freeze.rows.0", label: "No rows", run: freezeRows(0) },
      { id: "view.freeze.rows.1", label: "1 row", run: freezeRows(1) },
      { id: "view.freeze.rows.2", label: "2 rows", run: freezeRows(2) },
      "separator",
      { id: "view.freeze.columns.0", label: "No columns", run: freezeColumns(0) },
      { id: "view.freeze.columns.1", label: "1 column", run: freezeColumns(1) },
      { id: "view.freeze.columns.2", label: "2 columns", run: freezeColumns(2) },
      "separator",
      command("view.freeze.selection", "Up to current cell", SetSelectionFrozenCommand),
    ] },
    unavailable("view.group", "Group", "plugin"),
    unavailable("view.comments", "Comments", "server"),
    "separator",
    zoomMenu<SheetSession>(),
    fullScreen<SheetSession>(),
  ] };

  const insert: MenuGroup<Context> = { id: "insert", label: "Insert", entries: [
    { id: "insert.cells", label: "Cells", children: [
      command("insert.cells.right", "Insert cells and shift right", InsertRangeMoveRightConfirmCommand),
      command("insert.cells.down", "Insert cells and shift down", InsertRangeMoveDownConfirmCommand),
    ] },
    { id: "insert.rows", label: "Rows", children: [
      command("insert.rows.above", "Insert 1 row above", InsertRowBeforeCommand, { params: { value: 1 } }),
      command("insert.rows.below", "Insert 1 row below", InsertRowAfterCommand, { params: { value: 1 } }),
    ] },
    { id: "insert.columns", label: "Columns", children: [
      command("insert.columns.left", "Insert 1 column left", InsertColBeforeCommand, { params: { value: 1 } }),
      command("insert.columns.right", "Insert 1 column right", InsertColAfterCommand, { params: { value: 1 } }),
    ] },
    command("insert.sheet", "Sheet", InsertSheetCommand, { shortcut: "Shift+F11" }),
    "separator",
    unavailable("insert.table", "Tables", "plugin"),
    "separator",
    unavailable("insert.chart", "Chart", "plugin"),
    unavailable("insert.pivot", "Pivot table", "plugin"),
    unavailable("insert.image", "Image", "plugin"),
    unavailable("insert.drawing", "Drawing", "unsupported"),
    "separator",
    // The SDK's own function operations are not registered while its toolbar is off, so these go through the Facade.
    { id: "insert.function", label: "Function", children: [
      ...functions.map((name): Action => ({ id: `insert.function.${name}`, label: name, run: insertFunction(name) })),
      "separator" as const,
      unavailable("insert.function.more", "More functions", "planned"),
    ] },
    unavailable("insert.link", "Link", "plugin", "Mod+K"),
    "separator",
    unavailable("insert.checkbox", "Checkbox", "plugin"),
    unavailable("insert.dropdown", "Dropdown", "plugin"),
    "separator",
    unavailable("insert.comment", "Comment", "server", "Mod+Alt+M"),
    unavailable("insert.note", "Note", "plugin", "Shift+F2"),
  ] };

  const text: Action[] = [
    { id: "format.text.bold", label: "Bold", shortcut: "Mod+B", checked: ({ format }) => Boolean(format.bold), run: toggles.bold },
    { id: "format.text.italic", label: "Italic", shortcut: "Mod+I", checked: ({ format }) => Boolean(format.italic), run: toggles.italic },
    { id: "format.text.underline", label: "Underline", shortcut: "Mod+U", checked: ({ format }) => Boolean(format.underline), run: toggles.underline },
    { id: "format.text.strikethrough", label: "Strikethrough", shortcut: "Mod+Shift+X", checked: ({ format }) => Boolean(format.strikethrough), run: toggles.strikethrough },
  ];
  const format: MenuGroup<Context> = { id: "format", label: "Format", entries: [
    unavailable("format.theme", "Theme", "unsupported"),
    "separator",
    { id: "format.number", label: "Number", children: numberFormats.map(({ id, label, pattern }) => (
      { id: `format.number.${id}`, label, run: (context) => range(context)?.setNumberFormat(pattern) ?? false })) },
    { id: "format.text", label: "Text", children: text },
    { id: "format.alignment", label: "Alignment", children: [
      { id: "format.align.left", label: "Left", shortcut: "Mod+Shift+L", checked: ({ format }) => format.align === "left", run: align("left") },
      { id: "format.align.center", label: "Center", shortcut: "Mod+Shift+E", checked: ({ format }) => format.align === "center", run: align("center") },
      { id: "format.align.right", label: "Right", shortcut: "Mod+Shift+R", checked: ({ format }) => format.align === "right", run: align("right") },
      "separator",
      { id: "format.align.top", label: "Top", run: (context) => range(context)?.setVerticalAlignment("top") ?? false },
      { id: "format.align.middle", label: "Middle", run: (context) => range(context)?.setVerticalAlignment("middle") ?? false },
      { id: "format.align.bottom", label: "Bottom", run: (context) => range(context)?.setVerticalAlignment("bottom") ?? false },
    ] },
    { id: "format.wrapping", label: "Wrapping", children: [
      { id: "format.wrap.overflow", label: "Overflow", run: wrap(WrapStrategy.OVERFLOW) },
      { id: "format.wrap.wrap", label: "Wrap", checked: ({ format }) => Boolean(format.wrap), run: wrap(WrapStrategy.WRAP) },
      { id: "format.wrap.clip", label: "Clip", run: wrap(WrapStrategy.CLIP) },
    ] },
    { id: "format.rotation", label: "Rotation", children: [
      { id: "format.rotation.none", label: "None", run: (context) => range(context)?.setTextRotation(0) ?? false },
      { id: "format.rotation.up", label: "Tilt up", run: (context) => range(context)?.setTextRotation(45) ?? false },
      { id: "format.rotation.down", label: "Tilt down", run: (context) => range(context)?.setTextRotation(-45) ?? false },
      { id: "format.rotation.rotate-up", label: "Rotate up", run: (context) => range(context)?.setTextRotation(90) ?? false },
      { id: "format.rotation.rotate-down", label: "Rotate down", run: (context) => range(context)?.setTextRotation(-90) ?? false },
    ] },
    "separator",
    { id: "format.size", label: "Font size", children: sizeOptions.map(({ value }) => ({
      id: `format.size.${value}`, label: value, checked: ({ format }) => format.size === Number(value),
      run: (context) => range(context)?.setFontSize(Number(value)) ?? false,
    })) },
    { id: "format.merge", label: "Merge cells", children: [
      { id: "format.merge.all", label: "Merge all", run: (context) => range(context)?.merge() ?? false },
      { id: "format.merge.vertical", label: "Merge vertically", run: (context) => range(context)?.mergeVertically() ?? false },
      { id: "format.merge.horizontal", label: "Merge horizontally", run: (context) => range(context)?.mergeAcross() ?? false },
      { id: "format.merge.none", label: "Unmerge", run: (context) => range(context)?.breakApart() ?? false },
    ] },
    "separator",
    unavailable("format.table", "Convert to table", "plugin", "Mod+Alt+T"),
    unavailable("format.conditional", "Conditional formatting", "plugin"),
    unavailable("format.alternating", "Alternating colors", "unsupported"),
    "separator",
    command("format.clear", "Clear formatting", ClearSelectionFormatCommand, { shortcut: "Mod+\\" }),
  ] };

  const data: MenuGroup<Context> = { id: "data", label: "Data", entries: [
    unavailable("data.sort-sheet", "Sort sheet", "plugin"),
    unavailable("data.sort-range", "Sort range", "plugin"),
    "separator",
    unavailable("data.filter", "Create a filter", "plugin"),
    unavailable("data.filter-view", "Create filter view", "unsupported"),
    unavailable("data.slicer", "Add a slicer", "plugin"),
    "separator",
    unavailable("data.protect", "Protect sheets and ranges", "plugin"),
    unavailable("data.named-ranges", "Named ranges", "unsupported"),
    "separator",
    unavailable("data.validation", "Data validation", "plugin"),
    unavailable("data.split", "Split text to columns", "unsupported"),
  ] };

  const tools: MenuGroup<Context> = { id: "tools", label: "Tools", entries: [
    unavailable("tools.spelling", "Spelling", "unsupported"),
    unavailable("tools.notifications", "Notification settings", "server"),
    unavailable("tools.accessibility", "Accessibility", "unsupported"),
  ] };

  const downloads: Action[] = [
    unavailable("file.download.xlsx", "Microsoft Excel (.xlsx)", "server"),
    unavailable("file.download.pdf", "PDF (.pdf)", "server"),
    unavailable("file.download.csv", "Comma-separated values (.csv)", "server"),
  ];
  return [fileMenu<SheetSession>(downloads), edit, view, insert, format, data, tools, helpMenu<SheetSession>()];
}

export function toolbar(): ToolEntry<Context>[] {
  return [
    ...historyTools<SheetSession>(),
    "separator",
    zoomTool<SheetSession>(),
    "separator",
    { type: "select", id: "tool.number", label: "Number format",
      options: numberFormats.map(({ label, pattern }) => ({ value: pattern, label })),
      run: (context, pattern) => range(context)?.setNumberFormat(pattern) ?? false },
    "separator",
    { type: "select", id: "tool.font", label: "Font family", placeholder: "Font", options: fontOptions,
      value: ({ format }) => format.font, run: (context, font) => range(context)?.setFontFamily(font) ?? false },
    { type: "select", id: "tool.size", label: "Font size", placeholder: "Size", options: sizeOptions,
      value: ({ format }) => format.size === undefined ? undefined : String(format.size),
      run: (context, size) => range(context)?.setFontSize(Number(size)) ?? false },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, active: ({ format }) => Boolean(format.bold), run: toggles.bold },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, active: ({ format }) => Boolean(format.italic), run: toggles.italic },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, active: ({ format }) => Boolean(format.underline), run: toggles.underline },
    { type: "button", id: "tool.strikethrough", label: "Strikethrough", icon: Strikethrough, active: ({ format }) => Boolean(format.strikethrough), run: toggles.strikethrough },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline,
      run: (context, color) => range(context)?.setFontColor(color) ?? false,
      reset: { label: "Reset", run: ({ session }) => session.commands.execute(ResetTextColorCommand.id) } },
    "separator",
    { type: "color", id: "tool.fill", label: "Fill color", icon: PaintBucket,
      run: (context, color) => range(context)?.setBackground(color) ?? false,
      reset: { label: "Reset", run: ({ session }) => session.commands.execute(ResetBackgroundColorCommand.id) } },
    { type: "menu", id: "tool.borders", label: "Borders", icon: Grid2X2, entries: borders.map(({ type, label }) => ({
      id: `tool.borders.${type}`, label, run: (context: Context) => range(context)?.setBorder(type, BorderStyleTypes.THIN) ?? false,
    })) },
    { type: "button", id: "tool.merge", label: "Merge cells", icon: Merge, run: (context) => range(context)?.merge() ?? false },
    "separator",
    { type: "button", id: "tool.align.left", label: "Align left", icon: AlignLeft, active: ({ format }) => format.align === "left", run: align("left") },
    { type: "button", id: "tool.align.center", label: "Align center", icon: AlignCenter, active: ({ format }) => format.align === "center", run: align("center") },
    { type: "button", id: "tool.align.right", label: "Align right", icon: AlignRight, active: ({ format }) => format.align === "right", run: align("right") },
    { type: "button", id: "tool.wrap", label: "Wrap text", icon: WrapText, active: ({ format }) => Boolean(format.wrap),
      run: (context) => wrap(current(context).wrap ? WrapStrategy.OVERFLOW : WrapStrategy.WRAP)(context) },
  ];
}
