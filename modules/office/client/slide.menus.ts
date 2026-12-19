import { createElement } from "react";
import { can } from "@open-workspace/client-core/model";
import { sharingHere } from "@open-workspace/client-core/storage";
import { translateEntry } from "./translation-entry";
import {
  Baseline, Bold, ImagePlus, Italic, Link, MessageSquarePlus, PaintRoller, Play, Plus, Printer, Square, TransitionSlide, Type,
  Underline,
} from "@open-workspace/client-core/ui/icons";
import { SLIDE_THEME_PRESETS } from "@univerjs-pro/slides";
import { SlideCopySelectionOperation, SlideCutSelectionOperation } from "@univerjs-pro/slides-ui";
import { BulletListCommand, CheckListCommand, OrderListCommand } from "@univerjs/docs-ui";
import { PasteCommand } from "@univerjs/ui";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import type { EditorContext } from "./session";
import { ShapeGallery } from "./ShapeGallery";
import { TableGridPicker } from "./TableGridPicker";
import {
  accessibilityEntry, commandEntry, driveImageEntry, exportEntry, noExport, notificationSettingsEntry, commandRun, fileMenu, fontOptions, fullScreen, helpMenu, historyTools, pickImage, sizeOptions, unavailable, undoRedo,
  watermarkMenu, zoomMenu, zoomTool, type CommandRef,
} from "./shared";
import { SlidePageLayoutTypeEnum, type PageEdge, type SlideSession, type TextFormat } from "./slide";

// The menu structure, order and shortcuts follow Google Slides as captured on 2026-11-19.
// docs/ui/menus/slides.md records the decision for every entry.
// Commands of feature plugins are referenced by ID: several packages do not export them.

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
const backgrounds = [
  { value: "#ffffff", label: "White" }, { value: "#f1f3f4", label: "Light gray" }, { value: "#e0ece6", label: "Sage" },
  { value: "#f8e5da", label: "Clay" }, { value: "#eae0f5", label: "Lavender" },
];
const edges: { edge: PageEdge; label: string }[] = [
  { edge: "left", label: "Left" }, { edge: "center", label: "Center" }, { edge: "right", label: "Right" },
  { edge: "top", label: "Top" }, { edge: "middle", label: "Middle" }, { edge: "bottom", label: "Bottom" },
];

// Commands of the feature plugins, by ID. Those marked "slide" take the active slide as their target.
const commands = {
  print: "slide.operation.print-open",
  protection: "slide.operation.open-permission-panel",
  ruler: "slide.operation.contextmenu.toggle-ruler",
  speakerNotes: "slide.operation.contextmenu.open-speaker-notes-dialog",
  objects: "slide.operation.contextmenu.open-object-list-panel",
  formatOptions: "slide.operation.contextmenu.open-shape-panel",
  background: "slide.operation.contextmenu.open-background-panel",
  transition: "slide.operation.contextmenu.open-transition-panel",
  commentPanel: "slide.operation.open-comment-panel",
  comment: "slide.operation.start-comment-placement",
  chart: "slide.operation.insert.open-chart-dialog",
  link: "shape-text.operation.show-hyper-link-edit-popup",
  paintFormat: "ui.operation.activate-format-painter",
} as const;

// Text toggles read the format of the selected text when they run; `context.format` is only for display.
const toggle = (key: "bold" | "italic" | "underline" | "strikethrough") => ({ session }: Context) =>
  session.formatText({ [key]: !session.selectionFormat?.()[key] } as TextFormat);
const formatText = (style: TextFormat) => ({ session }: Context) => session.formatText(style);
const alignOnPage = (edge: PageEdge) => ({ session }: Context) => session.alignOnPage(edge);

const insertImage = async ({ session }: Context) => {
  const source = await pickImage();
  return source ? session.addImage(source) : undefined;
};

export function menus(session: SlideSession): MenuGroup<Context>[] {
  const command = (id: string, label: string, target: CommandRef, extra?: Parameters<typeof commandEntry<SlideSession>>[4]) =>
    commandEntry(session, id, label, target, extra);

  const print = commandRun(session, commands.print, { unitId: session.api.getActivePresentation()?.getId() });
  return [
    fileMenu<SlideSession>({
      kind: "slide",
      // The list and its order are Google Slides' File › Download.
      downloads: [
        exportEntry("Microsoft PowerPoint (.pptx)", "pptx"),
        noExport("ODP Document (.odp)", "odp"),
        // The SDK writes a PDF through the print dialog, where the browser saves the slides as a file.
        { id: "file.download.pdf", label: "PDF Document (.pdf)", reason: "unsupported", run: print },
        { id: "file.download.txt", label: "Plain Text (.txt)", run: ({ app }) => app.saveAs(new Blob([session.text()], { type: "text/plain" }), "txt") },
        noExport("JPEG image (.jpg, current slide)", "jpg"),
        noExport("PNG image (.png, current slide)", "png"),
        noExport("Scalable Vector Graphics (.svg, current slide)", "svg"),
      ],
      print,
    }),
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
      // The SDK opens the audience view in a second window served by the host application; that route is not built yet.
      unavailable("view.presenter", "Presenter view", "planned"),
      command("view.motion", "Motion", commands.transition, { shortcut: "Mod+Alt+Shift+B" }),
      command("view.comments", "Comments", commands.commentPanel),
      "separator",
      unavailable("view.grid", "Grid view", "unsupported", "Mod+Alt+1"),
      command("view.ruler", "Show ruler", commands.ruler),
      unavailable("view.guides", "Guides", "unsupported"),
      "separator",
      command("view.notes", "Show speaker notes", commands.speakerNotes),
      unavailable("view.filmstrip", "Show filmstrip", "unsupported"),
      // Univer's list of the objects on the slide; Google has no counterpart.
      command("view.objects", "Objects on this slide", commands.objects),
      "separator",
      watermarkMenu(session),
      zoomMenu<SlideSession>(),
      fullScreen<SlideSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      { id: "insert.image", label: "Image", children: [
        { id: "insert.image.upload", label: "Upload from computer", run: insertImage },
        driveImageEntry<SlideSession>((current, part) => current.addImage(part, true)),
      ] },
      { id: "insert.text", label: "Text box", run: ({ session }) => session.addText() },
      {
        id: "insert.shape", label: "Shape",
        panel: ({ session: current }, close) => createElement(ShapeGallery, {
          injector: current.injector,
          excludeTextBoxes: true,
          onClose: close,
          onSelect: (shape) => void current.addShape(shape),
        }),
      },
      unavailable("insert.diagram", "Diagram", "planned"),
      {
        id: "insert.table", label: "Table",
        panel: ({ session: current }, close) => createElement(TableGridPicker, {
          onClose: close,
          onSelect: (rows, cols) => void current.addTable(rows, cols),
        }),
      },
      command("insert.chart", "Chart", commands.chart),
      unavailable("insert.word-art", "Word art", "unsupported"),
      "separator",
      unavailable("insert.video", "Video", "unsupported"),
      unavailable("insert.audio", "Audio", "unsupported"),
      "separator",
      // Links apply to the text selected inside a shape.
      command("insert.link", "Link", commands.link, { shortcut: "Mod+K" }),
      command("insert.comment", "Comment", commands.comment, { shortcut: "Mod+Alt+M" }),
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
          { id: `format.text.size.${value}`, label: value, literal: true, checked: ({ format }) => format.size === Number(value), run: formatText({ size: Number(value) }) })) },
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
      unavailable("format.spacing", "Line & paragraph spacing", "unsupported"),
      // List commands act on the text being edited inside a shape.
      { id: "format.lists", label: "Bullets & numbering", children: [
        command("format.lists.ordered", "Numbered list", OrderListCommand, { shortcut: "Mod+Shift+7" }),
        command("format.lists.bullet", "Bulleted list", BulletListCommand, { shortcut: "Mod+Shift+8" }),
        command("format.lists.check", "Checklist", CheckListCommand, { shortcut: "Mod+Shift+9" }),
      ] },
      "separator",
      unavailable("format.table", "Table", "unsupported"),
      unavailable("format.image", "Image", "planned"),
      unavailable("format.borders", "Borders & lines", "unsupported"),
      "separator",
      command("format.options", "Format options", commands.formatOptions),
      unavailable("format.clear", "Clear formatting", "unsupported", "Mod+\\"),
    ] },
    { id: "slide", label: "Slide", entries: [
      { id: "slide.new", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
      "separator",
      { id: "slide.create", label: "Create a slide", children: layouts.map(({ layout, label }) => (
        { id: `slide.create.${layout}`, label, run: ({ session }) => session.addSlide(layout) })) },
      "separator",
      { id: "slide.duplicate", label: "Duplicate slide", run: ({ session }) => session.duplicateSlide() },
      { id: "slide.delete", label: "Delete slide", run: ({ session }) => session.deleteSlide() },
      unavailable("slide.skip", "Skip slide", "unsupported"),
      { id: "slide.move", label: "Move slide", children: [
        { id: "slide.move.start", label: "Move slide to beginning", shortcut: "Mod+Shift+ArrowUp", run: ({ session }) => session.moveSlide("start") },
        { id: "slide.move.up", label: "Move slide up", shortcut: "Mod+ArrowUp", run: ({ session }) => session.moveSlide("up") },
        { id: "slide.move.down", label: "Move slide down", shortcut: "Mod+ArrowDown", run: ({ session }) => session.moveSlide("down") },
        { id: "slide.move.end", label: "Move slide to end", shortcut: "Mod+Shift+ArrowDown", run: ({ session }) => session.moveSlide("end") },
      ] },
      "separator",
      command("slide.background", "Change background", commands.background),
      unavailable("slide.layout", "Apply layout", "unsupported"),
      command("slide.transition", "Transition", commands.transition),
      "separator",
      { id: "slide.theme", label: "Change theme", children: SLIDE_THEME_PRESETS.flatMap(({ id, name }) => id ? [
        { id: `slide.theme.${id}`, label: name ?? id, literal: true, run: ({ session }: Context) => session.setTheme(id) }] : []) },
    ] },
    { id: "arrange", label: "Arrange", entries: [
      { id: "arrange.order", label: "Order", children: [
        { id: "arrange.order.front", label: "Bring to front", shortcut: "Mod+Shift+ArrowUp", run: ({ session }) => session.reorder("front") },
        { id: "arrange.order.forward", label: "Bring forward", shortcut: "Mod+ArrowUp", run: ({ session }) => session.reorder("forward") },
        { id: "arrange.order.backward", label: "Send backward", shortcut: "Mod+ArrowDown", run: ({ session }) => session.reorder("backward") },
        { id: "arrange.order.back", label: "Send to back", shortcut: "Mod+Shift+ArrowDown", run: ({ session }) => session.reorder("back") },
      ] },
      { id: "arrange.align", label: "Align", children: edges.map(({ edge, label }) => (
        { id: `arrange.align.${edge}`, label, run: alignOnPage(edge) })) },
      { id: "arrange.distribute", label: "Distribute", children: [
        { id: "arrange.distribute.horizontal", label: "Horizontally", run: ({ session }) => session.distribute("horizontal") },
        { id: "arrange.distribute.vertical", label: "Vertically", run: ({ session }) => session.distribute("vertical") },
      ] },
      { id: "arrange.center", label: "Center on page", children: [
        { id: "arrange.center.horizontal", label: "Horizontally", run: alignOnPage("center") },
        { id: "arrange.center.vertical", label: "Vertically", run: alignOnPage("middle") },
      ] },
      { id: "arrange.rotate", label: "Rotate", children: [
        { id: "arrange.rotate.clockwise", label: "Rotate clockwise 90°", run: ({ session }) => session.rotate(90) },
        { id: "arrange.rotate.counter", label: "Rotate counter-clockwise 90°", run: ({ session }) => session.rotate(-90) },
        { id: "arrange.rotate.horizontal", label: "Flip horizontally", run: ({ session }) => session.flip("horizontal") },
        { id: "arrange.rotate.vertical", label: "Flip vertically", run: ({ session }) => session.flip("vertical") },
      ] },
      "separator",
      { id: "arrange.group", label: "Group", shortcut: "Mod+Alt+G", run: ({ session }) => session.group() },
      { id: "arrange.ungroup", label: "Ungroup", shortcut: "Mod+Alt+Shift+G", run: ({ session }) => session.ungroup() },
    ] },
    { id: "tools", label: "Tools", entries: [
      {
        id: "tools.spelling", label: "Spelling", phone: true,
        blocked: ({ file, server }) => !server || !sharingHere() ? "offline" : !can(file, "canEdit") && "access",
        run: ({ session: current }) => current.proofread.open(),
      },
      notificationSettingsEntry<SlideSession>(),
      translateEntry("slide", "Translate presentation"),
      // A slide and an object are protected from their own menus (PP1).
      command("tools.protect.slide", "Protect masters and layouts", commands.protection),
      accessibilityEntry<SlideSession>(),
    ] },
    helpMenu(session),
  ];
}

// The order and the entries follow the Google Slides toolbar: tools as icons, then Background, Theme and
// Transition as words. Tables and charts are in the Insert menu only. Layout is left out: the SDK cannot apply one.
export function toolbar(session: SlideSession): ToolEntry<Context>[] {
  const run = (target: CommandRef, params?: object) => commandRun(session, target, params);
  return [
    { type: "button", id: "tool.slide", label: "New slide", icon: Plus, run: ({ session }) => session.addSlide() },
    "separator",
    ...historyTools<SlideSession>(),
    { type: "button", id: "tool.print", label: "Print", icon: Printer, run: run(commands.print, { unitId: session.api.getActivePresentation()?.getId() }) },
    { type: "button", id: "tool.paint-format", label: "Paint format", icon: PaintRoller, run: run(commands.paintFormat) },
    zoomTool<SlideSession>(),
    "separator",
    { type: "button", id: "tool.text", label: "Text box", icon: Type, run: ({ session }) => session.addText() },
    { type: "button", id: "tool.image", label: "Image", icon: ImagePlus, run: insertImage },
    {
      type: "menu", id: "tool.shape", label: "Shape", icon: Square,
      primary: ({ session }) => session.addShape(),
      panel: ({ session }, close) => createElement(ShapeGallery, {
        injector: session.injector,
        excludeTextBoxes: true,
        onClose: close,
        onSelect: (shape) => void session.addShape(shape),
      }),
    },
    "separator",
    { type: "select", id: "tool.font", label: "Font family", placeholder: "Font", options: fontOptions, width: 55,
      value: ({ format }) => format.font, run: ({ session }, font) => session.formatText({ font }) },
    "separator",
    { type: "stepper", id: "tool.size", label: "Font size", decrease: "Decrease font size", increase: "Increase font size", min: 1, max: 400,
      value: ({ format }) => format.size, run: ({ session }, size) => session.formatText({ size }) },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, active: ({ format }) => Boolean(format.bold), run: toggle("bold") },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, active: ({ format }) => Boolean(format.italic), run: toggle("italic") },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, active: ({ format }) => Boolean(format.underline), run: toggle("underline") },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline, run: ({ session }, color) => session.formatText({ color }) },
    "separator",
    { type: "button", id: "tool.link", label: "Insert link", icon: Link, run: run(commands.link) },
    { type: "button", id: "tool.comment", label: "Insert comment", icon: MessageSquarePlus, run: run(commands.comment) },
    "separator",
    { type: "select", id: "tool.background", label: "Background", options: backgrounds,
      run: ({ session }, color) => session.setBackground(color) },
    "separator",
    { type: "select", id: "tool.theme", label: "Theme",
      options: SLIDE_THEME_PRESETS.flatMap(({ id, name }) => id ? [{ value: id, label: name ?? id, literal: true }] : []),
      run: ({ session }, id) => session.setTheme(id) },
    "separator",
    { type: "button", id: "tool.transition", label: "Transition", icon: TransitionSlide, showLabel: true, run: run(commands.transition) },
  ];
}

export function actions(): ToolEntry<Context>[] {
  return [{ type: "button", id: "action.present", label: "Slideshow", icon: Play, run: ({ session }) => session.present() }];
}
