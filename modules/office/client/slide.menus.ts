import { createElement } from "react";
import { can } from "@open-workspace/client-core/model";
import { sharingHere } from "@open-workspace/client-core/storage";
import { translateEntry } from "./translation-entry";
import {
  Baseline, Bold, Image, ImagePlus, Italic, Link, MessageSquarePlus, PaintRoller, Play, Plus, Presentation, Printer,
  SlidersHorizontal, Slideshow, Square, TransitionSlide, Type, Underline, UnfoldVertical, Upload,
} from "@open-workspace/client-core/ui/icons";
import { SlideCopySelectionOperation, SlideCutSelectionOperation } from "@univerjs-pro/slides-ui";
import { BulletListCommand, CheckListCommand, OrderListCommand } from "@univerjs/docs-ui";
import { PasteCommand } from "@univerjs/ui";
import type { MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import type { EditorContext } from "./session";
import { ShapeGallery } from "./ShapeGallery";
import { TableGridPicker } from "./TableGridPicker";
import {
  accessibilityEntry, commandEntry, driveImageEntry, driveImageTool, exportEntry, noExport, notificationSettingsEntry,
  commandRun, fileMenu, fontOptions, fullScreen, helpMenu, historyTools, pickImage, sizeOptions, unavailable, undoRedo,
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
const edges: { edge: PageEdge; label: string }[] = [
  { edge: "left", label: "Left" }, { edge: "center", label: "Center" }, { edge: "right", label: "Right" },
  { edge: "top", label: "Top" }, { edge: "middle", label: "Middle" }, { edge: "bottom", label: "Bottom" },
];
const lineSpacings = [
  { id: "single", label: "Single", value: 1 },
  { id: "1.15", label: "1.15", literal: true, value: 1.15 },
  { id: "1.5", label: "1.5", literal: true, value: 1.5 },
  { id: "double", label: "Double", value: 2 },
] as const;
const sameSpacing = (current: number | undefined, target: number) => current !== undefined && Math.abs(current - target) < 0.02;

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
  paragraph: "sidebar.operation.doc-paragraph-setting-panel",
  paintFormat: "ui.operation.activate-format-painter",
} as const;

// Selection-aware guards so tools and menus activate only when a matching slide object or text range is active.
const needsSelection = { blocked: ({ session }: Context) => session.selectedCount() > 0 ? false : "selection" as const };
const needsEditOrSelection = { blocked: ({ session }: Context) => session.isEditingText() || session.selectedCount() > 0 ? false : "selection" as const };
const needsObjectOnly = { blocked: ({ session }: Context) => !session.isEditingText() && session.selectedCount() > 0 ? false : "selection" as const };
const needsTextTarget = { blocked: ({ session }: Context) => session.hasTextTarget() ? false : "selection" as const };
const needsTextParagraphs = { blocked: ({ session }: Context) => session.hasTextParagraphs() ? false : "selection" as const };
const needsTextEdit = { blocked: ({ session }: Context) => session.isEditingText() ? false : "selection" as const };
const needsLinkSelection = { blocked: ({ session }: Context) => session.canInsertLink() ? false : "selection" as const };
const needsTwoObjects = { blocked: ({ session }: Context) => session.selectedCount() >= 2 ? false : "selection" as const };
const needsThreeObjects = { blocked: ({ session }: Context) => session.selectedCount() >= 3 ? false : "selection" as const };
const needsGroup = { blocked: ({ session }: Context) => session.selectedGroupCount() >= 1 ? false : "selection" as const };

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
      command("edit.cut", "Cut", SlideCutSelectionOperation, { shortcut: "Mod+X", ...needsEditOrSelection }),
      command("edit.copy", "Copy", SlideCopySelectionOperation, { shortcut: "Mod+C", ...needsEditOrSelection }),
      command("edit.paste", "Paste", PasteCommand, { shortcut: "Mod+V" }),
      unavailable("edit.paste-plain", "Paste without formatting", "unsupported", "Mod+Shift+V"),
      "separator",
      { id: "edit.select-all", label: "Select all", shortcut: "Mod+A", run: ({ session }) => session.selectAll() },
      { id: "edit.delete", label: "Delete", ...needsEditOrSelection, run: ({ session }) => session.deleteSelected() },
      { id: "edit.duplicate", label: "Duplicate", shortcut: "Mod+D", ...needsObjectOnly, run: ({ session }) => session.duplicateSelected() },
      "separator",
      unavailable("edit.find", "Find and replace", "unsupported", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      unavailable("view.mode", "Mode", "unsupported"),
      "separator",
      { id: "view.slideshow", label: "Slideshow", children: [
        { id: "view.slideshow.beginning", label: "Play from beginning", run: ({ session }) => session.present({ fromBeginning: true }) },
        { id: "view.slideshow.current", label: "Play from current slide", shortcut: "Mod+Enter", run: ({ session }) => session.present({ fromBeginning: false }) },
        "separator",
        { id: "view.slideshow.dual-beginning", label: "Dual-screen from beginning", run: ({ session }) => session.present({ fromBeginning: true, dualScreen: true }) },
        { id: "view.slideshow.dual-current", label: "Dual-screen from current slide", run: ({ session }) => session.present({ fromBeginning: false, dualScreen: true }) },
      ] },
      { id: "view.presenter", label: "Presenter view", run: ({ session }) => session.present({ fromBeginning: false, dualScreen: true }) },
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
      // Links apply to a text range selected while editing inside a shape.
      command("insert.link", "Link", commands.link, { shortcut: "Mod+K", ...needsLinkSelection }),
      command("insert.comment", "Comment", commands.comment, { shortcut: "Mod+Alt+M" }),
      "separator",
      { id: "insert.slide", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
      unavailable("insert.slide-numbers", "Slide numbers", "unsupported"),
    ] },
    { id: "format", label: "Format", entries: [
      { id: "format.text", label: "Text", ...needsTextTarget, children: [
        { id: "format.text.bold", label: "Bold", shortcut: "Mod+B", checked: ({ format }) => Boolean(format.bold), run: toggle("bold") },
        { id: "format.text.italic", label: "Italic", shortcut: "Mod+I", checked: ({ format }) => Boolean(format.italic), run: toggle("italic") },
        { id: "format.text.underline", label: "Underline", shortcut: "Mod+U", checked: ({ format }) => Boolean(format.underline), run: toggle("underline") },
        { id: "format.text.strikethrough", label: "Strikethrough", shortcut: "Mod+Shift+X", checked: ({ format }) => Boolean(format.strikethrough), run: toggle("strikethrough") },
        "separator",
        { id: "format.text.size", label: "Font size", children: sizeOptions.map(({ value }) => (
          { id: `format.text.size.${value}`, label: value, literal: true, checked: ({ format }) => format.size === Number(value), run: formatText({ size: Number(value) }) })) },
      ] },
      { id: "format.align", label: "Align & indent", ...needsTextTarget, children: [
        { id: "format.align.left", label: "Left", shortcut: "Mod+Shift+L", run: formatText({ align: "left" }) },
        { id: "format.align.center", label: "Center", shortcut: "Mod+Shift+E", run: formatText({ align: "center" }) },
        { id: "format.align.right", label: "Right", shortcut: "Mod+Shift+R", run: formatText({ align: "right" }) },
        "separator",
        { id: "format.align.top", label: "Top", run: formatText({ valign: "top" }) },
        { id: "format.align.middle", label: "Middle", run: formatText({ valign: "middle" }) },
        { id: "format.align.bottom", label: "Bottom", run: formatText({ valign: "bottom" }) },
      ] },
      { id: "format.spacing", label: "Line & paragraph spacing", ...needsTextParagraphs, children: [
        ...lineSpacings.map((item) => ({
          id: `format.spacing.${item.id}`, label: item.label, ...("literal" in item ? { literal: true } : {}),
          checked: ({ format }: Context) => sameSpacing(format.lineSpacing, item.value),
          run: ({ session: current }: Context) => current.setLineSpacing(item.value),
        })),
        "separator",
        {
          id: "format.spacing.before", label: "Add space before paragraph",
          labelFor: ({ format }) => (format.spaceAbove ?? 0) > 0
            ? { key: "remove", label: "Remove space before paragraph" }
            : { key: "add", label: "Add space before paragraph" },
          run: ({ session: current }) => current.toggleParagraphSpace("above"),
        },
        {
          id: "format.spacing.after", label: "Add space after paragraph",
          labelFor: ({ format }) => (format.spaceBelow ?? 0) > 0
            ? { key: "remove", label: "Remove space after paragraph" }
            : { key: "add", label: "Add space after paragraph" },
          run: ({ session: current }) => current.toggleParagraphSpace("below"),
        },
        "separator",
        command("format.spacing.custom", "Custom spacing", commands.paragraph, needsTextEdit),
      ] },
      // List commands act on the text being edited inside a shape.
      { id: "format.lists", label: "Bullets & numbering", ...needsTextEdit, children: [
        command("format.lists.ordered", "Numbered list", OrderListCommand, { shortcut: "Mod+Shift+7" }),
        command("format.lists.bullet", "Bulleted list", BulletListCommand, { shortcut: "Mod+Shift+8" }),
        command("format.lists.check", "Checklist", CheckListCommand, { shortcut: "Mod+Shift+9" }),
      ] },
      "separator",
      unavailable("format.table", "Table", "unsupported"),
      unavailable("format.image", "Image", "planned"),
      unavailable("format.borders", "Borders & lines", "unsupported"),
      "separator",
      command("format.options", "Format options", commands.formatOptions, needsSelection),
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
      unavailable("slide.theme", "Change theme", "unsupported"),
    ] },
    { id: "arrange", label: "Arrange", entries: [
      { id: "arrange.order", label: "Order", ...needsSelection, children: [
        { id: "arrange.order.front", label: "Bring to front", shortcut: "Mod+Shift+ArrowUp", run: ({ session }) => session.reorder("front") },
        { id: "arrange.order.forward", label: "Bring forward", shortcut: "Mod+ArrowUp", run: ({ session }) => session.reorder("forward") },
        { id: "arrange.order.backward", label: "Send backward", shortcut: "Mod+ArrowDown", run: ({ session }) => session.reorder("backward") },
        { id: "arrange.order.back", label: "Send to back", shortcut: "Mod+Shift+ArrowDown", run: ({ session }) => session.reorder("back") },
      ] },
      { id: "arrange.align", label: "Align", ...needsSelection, children: edges.map(({ edge, label }) => (
        { id: `arrange.align.${edge}`, label, run: alignOnPage(edge) })) },
      { id: "arrange.distribute", label: "Distribute", ...needsThreeObjects, children: [
        { id: "arrange.distribute.horizontal", label: "Horizontally", run: ({ session }) => session.distribute("horizontal") },
        { id: "arrange.distribute.vertical", label: "Vertically", run: ({ session }) => session.distribute("vertical") },
      ] },
      { id: "arrange.center", label: "Center on page", ...needsSelection, children: [
        { id: "arrange.center.horizontal", label: "Horizontally", run: alignOnPage("center") },
        { id: "arrange.center.vertical", label: "Vertically", run: alignOnPage("middle") },
      ] },
      { id: "arrange.rotate", label: "Rotate", ...needsSelection, children: [
        { id: "arrange.rotate.clockwise", label: "Rotate clockwise 90°", run: ({ session }) => session.rotate(90) },
        { id: "arrange.rotate.counter", label: "Rotate counter-clockwise 90°", run: ({ session }) => session.rotate(-90) },
        { id: "arrange.rotate.horizontal", label: "Flip horizontally", run: ({ session }) => session.flip("horizontal") },
        { id: "arrange.rotate.vertical", label: "Flip vertically", run: ({ session }) => session.flip("vertical") },
      ] },
      "separator",
      { id: "arrange.group", label: "Group", shortcut: "Mod+Alt+G", ...needsTwoObjects, run: ({ session }) => session.group() },
      { id: "arrange.ungroup", label: "Ungroup", shortcut: "Mod+Alt+Shift+G", ...needsGroup, run: ({ session }) => session.ungroup() },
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

// The order and the entries follow the Google Slides toolbar: tools as icons, then Background and Transition as words.
// Text controls activate once a text box or text-bearing shape is selected or edited. Layout and Theme are left out:
// the SDK cannot apply layouts or visually restyle slides with themes.
export function toolbar(session: SlideSession): ToolEntry<Context>[] {
  const run = (target: CommandRef, params?: object) => commandRun(session, target, params);
  return [
    { type: "button", id: "tool.slide", label: "New slide", icon: Plus, run: ({ session }) => session.addSlide() },
    "separator",
    ...historyTools<SlideSession>(),
    { type: "button", id: "tool.print", label: "Print", icon: Printer, run: run(commands.print, { unitId: session.api.getActivePresentation()?.getId() }) },
    { type: "button", id: "tool.paint-format", label: "Paint format", icon: PaintRoller, ...needsSelection, run: run(commands.paintFormat) },
    zoomTool<SlideSession>(),
    "separator",
    { type: "button", id: "tool.text", label: "Text box", icon: Type, run: ({ session }) => session.addText() },
    { type: "menu", id: "tool.image", label: "Image", icon: ImagePlus, entries: [
      { id: "tool.image.upload", label: "Upload from computer", icon: Upload, run: insertImage },
      driveImageTool<SlideSession>((current, part) => current.addImage(part, true)),
    ] },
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
    { type: "select", id: "tool.font", label: "Font family", placeholder: "Font", options: fontOptions, width: 55, ...needsTextTarget,
      value: ({ format }) => format.font, run: ({ session }, font) => session.formatText({ font }) },
    "separator",
    { type: "stepper", id: "tool.size", label: "Font size", decrease: "Decrease font size", increase: "Increase font size", min: 1, max: 400,
      value: ({ format }) => format.size, run: ({ session }, size) => session.formatText({ size }) },
    "separator",
    { type: "button", id: "tool.bold", label: "Bold", icon: Bold, shortcut: "Mod+B", ...needsTextTarget, active: ({ format }) => Boolean(format.bold), run: toggle("bold") },
    { type: "button", id: "tool.italic", label: "Italic", icon: Italic, shortcut: "Mod+I", ...needsTextTarget, active: ({ format }) => Boolean(format.italic), run: toggle("italic") },
    { type: "button", id: "tool.underline", label: "Underline", icon: Underline, shortcut: "Mod+U", ...needsTextTarget, active: ({ format }) => Boolean(format.underline), run: toggle("underline") },
    { type: "color", id: "tool.color", label: "Text color", icon: Baseline, ...needsTextTarget,
      value: ({ format }) => format.textColor, run: ({ session }, color) => session.formatText({ color }) },
    { type: "menu", id: "tool.spacing", label: "Line & paragraph spacing", icon: UnfoldVertical, ...needsTextParagraphs, entries: [
      ...lineSpacings.map((item) => ({
        id: `tool.spacing.${item.id}`, label: item.label, ...("literal" in item ? { literal: true } : {}),
        checked: ({ format }: Context) => sameSpacing(format.lineSpacing, item.value),
        run: ({ session: current }: Context) => current.setLineSpacing(item.value),
      })),
      "separator",
      {
        id: "tool.spacing.before", label: "Add space before paragraph", icon: UnfoldVertical,
        labelFor: ({ format }: Context) => (format.spaceAbove ?? 0) > 0
          ? { key: "remove", label: "Remove space before paragraph" }
          : { key: "add", label: "Add space before paragraph" },
        run: ({ session: current }: Context) => current.toggleParagraphSpace("above"),
      },
      {
        id: "tool.spacing.after", label: "Add space after paragraph", icon: UnfoldVertical,
        labelFor: ({ format }: Context) => (format.spaceBelow ?? 0) > 0
          ? { key: "remove", label: "Remove space after paragraph" }
          : { key: "add", label: "Add space after paragraph" },
        run: ({ session: current }: Context) => current.toggleParagraphSpace("below"),
      },
      "separator",
      {
        id: "tool.spacing.custom", label: "Custom spacing", icon: SlidersHorizontal,
        blocked: ({ session: current }: Context) => !current.commands.has(commands.paragraph) ? "plugin" : !current.isEditingText() ? "selection" : false,
        run: ({ session: current }: Context) => current.commands.execute(commands.paragraph),
      },
    ] },
    "separator",
    { type: "button", id: "tool.link", label: "Insert link", icon: Link, shortcut: "Mod+K", ...needsLinkSelection, run: run(commands.link) },
    { type: "button", id: "tool.comment", label: "Insert comment", icon: MessageSquarePlus, shortcut: "Mod+Alt+M", run: run(commands.comment) },
    "separator",
    { type: "button", id: "tool.background", label: "Background", icon: Image, showLabel: true, run: run(commands.background) },
    "separator",
    { type: "button", id: "tool.transition", label: "Transition", icon: TransitionSlide, showLabel: true, run: run(commands.transition) },
  ];
}

export function actions(): ToolEntry<Context>[] {
  return [{
    type: "menu",
    id: "action.present",
    label: "Slideshow",
    icon: Play,
    primary: ({ session }) => session.present({ fromBeginning: false }),
    entries: [
      { id: "action.present.beginning", label: "Play from beginning", icon: Play, run: ({ session }) => session.present({ fromBeginning: true }) },
      { id: "action.present.current", label: "Play from current slide", icon: Slideshow, run: ({ session }) => session.present({ fromBeginning: false }) },
      "separator",
      { id: "action.present.dual-beginning", label: "Dual-screen from beginning", icon: Presentation, run: ({ session }) => session.present({ fromBeginning: true, dualScreen: true }) },
      { id: "action.present.dual-current", label: "Dual-screen from current slide", icon: Presentation, run: ({ session }) => session.present({ fromBeginning: false, dualScreen: true }) },
    ],
  }];
}
