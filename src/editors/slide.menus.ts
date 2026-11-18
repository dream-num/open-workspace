import { Play, Plus, Square, Type } from "lucide-react";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { EditorContext } from "./session";
import { fileMenu, fullScreen, helpMenu, historyTools, unavailable, undoRedo, zoomMenu, zoomTool } from "./shared";
import type { SlideSession } from "./slide";

// Top-level menus follow Google Slides. Entries marked `planned` have SDK support that is not wired up yet;
// the full item-by-item comparison against Google Slides is the next pass.

type Context = EditorContext<SlideSession>;

export function menus(): MenuGroup<Context>[] {
  return [
    fileMenu<SlideSession>([
      unavailable("file.download.pptx", "Microsoft PowerPoint (.pptx)", "server"),
      unavailable("file.download.pdf", "PDF (.pdf)", "server"),
    ]),
    { id: "edit", label: "Edit", entries: [
      ...undoRedo<SlideSession>(),
      "separator",
      unavailable("edit.find", "Find and replace", "unsupported", "Mod+Shift+H"),
    ] },
    { id: "view", label: "View", entries: [
      { id: "view.slideshow", label: "Slideshow", shortcut: "Mod+Enter", run: ({ session }) => session.present() },
      "separator",
      zoomMenu<SlideSession>(),
      fullScreen<SlideSession>(),
    ] },
    { id: "insert", label: "Insert", entries: [
      unavailable("insert.image", "Image", "planned"),
      { id: "insert.text", label: "Text box", run: ({ session }) => session.addText() },
      { id: "insert.shape", label: "Shape", run: ({ session }) => session.addShape() },
      unavailable("insert.table", "Table", "planned"),
      unavailable("insert.chart", "Chart", "planned"),
      "separator",
      unavailable("insert.comment", "Comment", "server", "Mod+Alt+M"),
      "separator",
      { id: "insert.slide", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
    ] },
    { id: "format", label: "Format", entries: [
      unavailable("format.text", "Text", "planned"),
      unavailable("format.align", "Align & indent", "planned"),
      unavailable("format.lists", "Bullets & numbering", "planned"),
    ] },
    { id: "slide", label: "Slide", entries: [
      { id: "slide.new", label: "New slide", shortcut: "Ctrl+M", run: ({ session }) => session.addSlide() },
      unavailable("slide.duplicate", "Duplicate slide", "planned"),
      unavailable("slide.delete", "Delete slide", "planned"),
      "separator",
      unavailable("slide.layout", "Apply layout", "planned"),
    ] },
    { id: "arrange", label: "Arrange", entries: [
      unavailable("arrange.order", "Order", "planned"),
      unavailable("arrange.align", "Align", "planned"),
    ] },
    { id: "tools", label: "Tools", entries: [unavailable("tools.spelling", "Spelling", "unsupported")] },
    helpMenu<SlideSession>(),
  ];
}

export function toolbar(): ToolEntry<Context>[] {
  return [
    ...historyTools<SlideSession>(),
    "separator",
    zoomTool<SlideSession>(),
    "separator",
    { type: "button", id: "tool.slide", label: "New slide", icon: Plus, showLabel: true, run: ({ session }) => session.addSlide() },
    { type: "button", id: "tool.text", label: "Text box", icon: Type, showLabel: true, run: ({ session }) => session.addText() },
    { type: "button", id: "tool.shape", label: "Shape", icon: Square, showLabel: true, run: ({ session }) => session.addShape() },
  ];
}

export function actions(): ToolEntry<Context>[] {
  return [{ type: "button", id: "action.present", label: "Present", icon: Play, run: ({ session }) => session.present() }];
}
