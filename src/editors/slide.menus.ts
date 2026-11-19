import { Baseline, Bold, ImagePlus, Italic, Play, Plus, Square, Type, Underline } from "lucide-react";
import { SlideCopySelectionOperation, SlideCutSelectionOperation } from "@univerjs-pro/slides-ui";
import { PasteCommand } from "@univerjs/ui";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { EditorContext } from "./session";
import { commandEntry, fileMenu, fullScreen, helpMenu, historyTools, pickImage, sizeOptions, unavailable, undoRedo, zoomMenu, zoomTool } from "./shared";
import { SlidePageLayoutTypeEnum, type PageEdge, type ShapeKind, type SlideSession, type TextFormat } from "./slide";

// The menu structure, order and shortcuts follow Google Slides as captured on 2026-11-19.
// docs/menus/slides.md records the decision for every entry. `planned` entries have SDK support
// that still needs a selection-aware bridge before they can act on the selected element.

type Context = EditorContext<SlideSession>;

const layouts = [
  { layout: SlidePageLayoutTypeEnum.Title, label: "Title slide" },
  { layout: SlidePageLayoutTypeEnum.SectionHeader, label: "Section header" },
  { layout: SlidePageLayoutTypeEnum.TitleAndBody, label: "Title and body" },
  { layout: SlidePageLayoutTypeEnum.TwoColumns, label: "Title and two columns" },
  { layout: SlidePageLayoutTypeEnum.TitleOnly, label: "Title only" },
  { layout: SlidePageLayoutTypeEnum.Comparison, label: "Comparison" },
  { layout: SlidePageLayoutTypeEnum.PictureWithCaption, label: "Picture with caption" },
  { layout: SlidePageLayoutTypeEnum.Blank, label: "Blank" },
];
const shapes: { kind: ShapeKind; label: string }[] = [
  { kind: "Rect", label: "Rectangle" }, { kind: "RoundRect", label: "Rounded rectangle" }, { kind: "Ellipse", label: "Ellipse" },
  { kind: "Triangle", label: "Triangle" }, { kind: "Diamond", label: "Diamond" }, { kind: "RightArrow", label: "Right arrow" },
  { kind: "Star5", label: "Star" },
];
const backgrounds = [
  { value: "#ffffff", label: "White" }, { value: "#f1f3f4", label: "Light gray" }, { value: "#e0ece6", label: "Sage" },
  { value: "#f8e5da", label: "Clay" }, { value: "#eae0f5", label: "Lavender" },
];
// Text toggles read the format of the selected text when they run; `context.format` is only for display.
const toggle = (key: "bold" | "italic" | "underline" | "strikethrough") => ({ session }: Context) =>
  session.formatText({ [key]: !session.selectionFormat?.()[key] } as TextFormat);
const formatText = (style: TextFormat) => ({ session }: Context) => session.formatText(style);
const alignOnPage = (edge: PageEdge) => ({ session }: Context) => session.alignOnPage(edge);
const edges: { edge: PageEdge; label: string }[] = [
  { edge: "left", label: "Left" }, { edge: "center", label: "Center" }, { edge: "right", label: "Right" },
  { edge: "top", label: "Top" }, { edge: "middle", label: "Middle" }, { edge: "bottom", label: "Bottom" },
];

const insertImage = async ({ session }: Context) => {
  const source = await pickImage();
  return source ? session.addImage(source) : undefined;
};

export function menus(session: SlideSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: { id: string }, extra?: Parameters<typeof commandEntry<SlideSession>>[4]) =>
    commandEntry(session, id, label, target, extra);

  return [
    fileMenu<SlideSession>([
      unavailable("file.download.pptx", "Microsoft PowerPoint (.pptx)", "server"),
      unavailable("file.download.pdf", "PDF (.pdf)", "server"),
    ]),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<SlideSession>(),
      "separator",
      command("edit.cut", "Cut", SlideCutSelectionOperation, { shortcut: "Mod+X" }),
      command("edit.copy", "Copy", SlideCopySelectionOperation, { shortcut: "Mod+C" }),
      command("edit.paste", "Paste", PasteCommand, { shortcut: "Mod+V" }),
      unavailable("edit.paste-plain", "Paste without formatting", "unsupported", "Mod+Shift+V"),
      "separator",
      { id: "edit.select-all", label: "Select all", shortcut: "Mod+A", run: ({ session }) => session.selectAll() },
      { id: "edit.delete", label: "Delete", run: ({ session }) => session.deleteSelected() },
      { id: "edit.duplicate", label: "Duplicate", shortcut: "Mod+D", run: ({ session }) => session.duplicateSelected() },
      "separator",
      unavailable("edit.find", "Find and replace", "unsupported", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      unavailable("view.mode", "Mode", "unsupported"),
      "separator",
      { id: "view.slideshow", label: "Slideshow", shortcut: "Mod+Enter", run: ({ session }) => session.present() },
      unavailable("view.motion", "Motion", "unsupported"),
      unavailable("view.comments", "Comments", "server"),
      "separator",
      unavailable("view.grid", "Grid view", "unsupported", "Mod+Alt+1"),
      unavailable("view.ruler", "Show ruler", "unsupported"),
      unavailable("view.guides", "Guides", "unsupported"),
      "separator",
      unavailable("view.notes", "Show speaker notes", "planned"),
      unavailable("view.filmstrip", "Show filmstrip", "unsupported"),
      "separator",
      zoomMenu<SlideSession>(),
      fullScreen<SlideSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      { id: "insert.image", label: "Image", run: insertImage },
      { id: "insert.text", label: "Text box", run: ({ session }) => session.addText() },
      { id: "insert.shape", label: "Shape", children: shapes.map(({ kind, label }) => (
        { id: `insert.shape.${kind}`, label, run: ({ session }) => session.addShape(kind) })) },
      unavailable("insert.diagram", "Diagram", "planned"),
      unavailable("insert.table", "Table", "plugin"),
      unavailable("insert.chart", "Chart", "plugin"),
      unavailable("insert.line", "Line", "planned"),
      unavailable("insert.word-art", "Word art", "unsupported"),
      "separator",
      unavailable("insert.video", "Video", "unsupported"),
      unavailable("insert.audio", "Audio", "unsupported"),
      "separator",
      unavailable("insert.link", "Link", "unsupported", "Mod+K"),
      unavailable("insert.comment", "Comment", "server", "Mod+Alt+M"),
      "separator",
      { id: "insert.slide", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
      unavailable("insert.slide-numbers", "Slide numbers", "unsupported"),
    ] },
    { id: "format", label: "Format", entries: [
      { id: "format.text", label: "Text", children: [
        { id: "format.text.bold", label: "Bold", shortcut: "Mod+B", checked: ({ format }) => Boolean(format.bold), run: toggle("bold") },
        { id: "format.text.italic", label: "Italic", shortcut: "Mod+I", checked: ({ format }) => Boolean(format.italic), run: toggle("italic") },
        { id: "format.text.underline", label: "Underline", shortcut: "Mod+U", checked: ({ format }) => Boolean(format.underline), run: toggle("underline") },
        { id: "format.text.strikethrough", label: "Strikethrough", shortcut: "Mod+Shift+X", checked: ({ format }) => Boolean(format.strikethrough), run: toggle("strikethrough") },
        "separator",
        { id: "format.text.size", label: "Font size", children: sizeOptions.map(({ value }) => (
          { id: `format.text.size.${value}`, label: value, checked: ({ format }) => format.size === Number(value), run: formatText({ size: Number(value) }) })) },
      ] },
      { id: "format.align", label: "Align & indent", children: [
        { id: "format.align.left", label: "Left", shortcut: "Mod+Shift+L", run: formatText({ align: "left" }) },
        { id: "format.align.center", label: "Center", shortcut: "Mod+Shift+E", run: formatText({ align: "center" }) },
        { id: "format.align.right", label: "Right", shortcut: "Mod+Shift+R", run: formatText({ align: "right" }) },
        "separator",
        { id: "format.align.top", label: "Top", run: formatText({ valign: "top" }) },
        { id: "format.align.middle", label: "Middle", run: formatText({ valign: "middle" }) },
        { id: "format.align.bottom", label: "Bottom", run: formatText({ valign: "bottom" }) },
      ] },
      unavailable("format.spacing", "Line & paragraph spacing", "planned"),
      unavailable("format.lists", "Bullets & numbering", "planned"),
      "separator",
      unavailable("format.table", "Table", "plugin"),
      unavailable("format.image", "Image", "planned"),
      unavailable("format.borders", "Borders & lines", "planned"),
      "separator",
      unavailable("format.options", "Format options", "planned"),
      unavailable("format.clear", "Clear formatting", "unsupported", "Mod+\\"),
    ] },
    { id: "slide", label: "Slide", entries: [
      { id: "slide.new", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
      "separator",
      { id: "slide.create", label: "Create a slide", children: layouts.map(({ layout, label }) => (
        { id: `slide.create.${layout}`, label, run: ({ session }) => session.addSlide(layout) })) },
      "separator",
      unavailable("slide.duplicate", "Duplicate slide", "planned"),
      { id: "slide.delete", label: "Delete slide", run: ({ session }) => session.deleteSlide() },
      unavailable("slide.skip", "Skip slide", "unsupported"),
      { id: "slide.move", label: "Move slide", children: [
        { id: "slide.move.start", label: "Move slide to beginning", shortcut: "Mod+Shift+ArrowUp", run: ({ session }) => session.moveSlide("start") },
        { id: "slide.move.up", label: "Move slide up", shortcut: "Mod+ArrowUp", run: ({ session }) => session.moveSlide("up") },
        { id: "slide.move.down", label: "Move slide down", shortcut: "Mod+ArrowDown", run: ({ session }) => session.moveSlide("down") },
        { id: "slide.move.end", label: "Move slide to end", shortcut: "Mod+Shift+ArrowDown", run: ({ session }) => session.moveSlide("end") },
      ] },
      "separator",
      { id: "slide.background", label: "Change background", children: backgrounds.map(({ value, label }) => (
        { id: `slide.background.${value}`, label, run: ({ session }) => session.setBackground(value) })) },
      unavailable("slide.layout", "Apply layout", "unsupported"),
      unavailable("slide.transition", "Transition", "planned"),
      "separator",
      unavailable("slide.theme", "Change theme", "unsupported"),
    ] },
    { id: "arrange", label: "Arrange", entries: [
      { id: "arrange.order", label: "Order", children: [
        { id: "arrange.order.front", label: "Bring to front", shortcut: "Mod+Shift+ArrowUp", run: ({ session }) => session.reorder("front") },
        { id: "arrange.order.back", label: "Send to back", shortcut: "Mod+Shift+ArrowDown", run: ({ session }) => session.reorder("back") },
      ] },
      { id: "arrange.align", label: "Align", children: edges.map(({ edge, label }) => (
        { id: `arrange.align.${edge}`, label, run: alignOnPage(edge) })) },
      unavailable("arrange.distribute", "Distribute", "planned"),
      { id: "arrange.center", label: "Center on page", children: [
        { id: "arrange.center.horizontal", label: "Horizontally", run: alignOnPage("center") },
        { id: "arrange.center.vertical", label: "Vertically", run: alignOnPage("middle") },
      ] },
      unavailable("arrange.rotate", "Rotate", "planned"),
      "separator",
      { id: "arrange.group", label: "Group", shortcut: "Mod+Alt+G", run: ({ session }) => session.group() },
      { id: "arrange.ungroup", label: "Ungroup", shortcut: "Mod+Alt+Shift+G", run: ({ session }) => session.ungroup() },
    ] },
    { id: "tools", label: "Tools", entries: [
      unavailable("tools.spelling", "Spelling", "unsupported"),
      unavailable("tools.notifications", "Notification settings", "server"),
      unavailable("tools.accessibility", "Accessibility", "unsupported"),
    ] },
    helpMenu<SlideSession>(),
  ];
}

export function toolbar(): ToolEntry<Context>[] {
  return [
    { type: "button", id: "tool.slide", label: "New slide", icon: Plus, showLabel: true, run: ({ session }) => session.addSlide() },
    "separator",
    ...historyTools<SlideSession>(),
    "separator",
    zoomTool<SlideSession>(),
    "separator",
    { type: "button", id: "tool.text", label: "Text box", icon: Type, showLabel: true, run: ({ session }) => session.addText() },
    { type: "button", id: "tool.image", label: "Image", icon: ImagePlus, run: insertImage },
    { type: "button", id: "tool.shape", label: "Shape", icon: Square, showLabel: true, run: ({ session }) => session.addShape() },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, active: ({ format }) => Boolean(format.bold), run: toggle("bold") },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, active: ({ format }) => Boolean(format.italic), run: toggle("italic") },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, active: ({ format }) => Boolean(format.underline), run: toggle("underline") },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline, run: ({ session }, color) => session.formatText({ color }) },
    "separator",
    { type: "select", id: "tool.background", label: "Background", options: backgrounds,
      run: ({ session }, color) => session.setBackground(color) },
  ];
}

export function actions(): ToolEntry<Context>[] {
  return [{ type: "button", id: "action.present", label: "Present", icon: Play, run: ({ session }) => session.present() }];
}
