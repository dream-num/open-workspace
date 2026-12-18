import type { IconComponent } from "./symbol";
import {
  Accessibility, AlignCenter, AlignHorizontalJustifyCenter, AlignHorizontalSpaceAround, AlignJustify, AlignLeft, AlignRight,
  ArrowDownAZ, ArrowUpDown, Bell, Bold, BookOpen, Bookmark, ChartColumn, ChartLine, CircleCheckBig, CircleChevronDown,
  ClipboardList, ClipboardPaste, ClipboardType, Code, Columns2, Columns3, Copy, CopyPlus, Download, Droplet, Eye, EyeOff,
  File, FilePlus, FolderInput, FolderOpen, GalleryVertical, Globe, Grid2X2, Grid3x3, Group, Hash, Heading, History, Image,
  Import, IndentDecrease, IndentIncrease, Info, Italic, Keyboard, Layers, LayoutTemplate, Link, List, ListChecks, ListFilter,
  ListOrdered, ListTree, Lock, Mail, Maximize, MessageSquare, MessageSquarePlus, Minus, MoveVertical, PaintBucket, Paintbrush,
  Palette, PanelTop, Pencil, PenLine, Pi, Pilcrow, Play, Plus, Presentation, Printer, RectangleVertical, Redo2,
  RemoveFormatting, Replace, RotateCw, RotateRight, Rows3, Ruler, Scissors, SeparatorHorizontal, Settings, Shapes, Sigma,
  SlidersHorizontal, Smartphone, SpellCheck, SquareCheck, SquareDashed, SquareSplitHorizontal, StickyNote, Strikethrough,
  Subscript, Superscript, Table, TableCellsMerge, TableProperties, Tag, TextCursorInput, TextSize, TransitionSlide, Trash2,
  Type, Underline, Undo2, UnfoldVertical, Ungroup, UserPlus, Video, Volume2, WholeWord, WrapText, ZoomIn,
} from "./icons";

/**
 * The icon in front of a menu entry, by entry ID. The Google editors put an icon on most top-level entries;
 * keeping them in one table means a product's menu definition only names the entry.
 */
const icons: Record<string, IconComponent> = {
  "file.new": FilePlus, "file.open": FolderOpen, "file.import": Import, "file.copy": Copy, "file.share": UserPlus, "file.email": Mail,
  "file.download": Download, "file.rename": PenLine, "file.move": FolderInput, "file.trash": Trash2, "file.history": History,
  "file.offline": CircleCheckBig, "file.details": Info, "file.language": Globe, "file.page-setup": File, "file.print": Printer,
  "file.settings": Settings, "file.review": MessageSquare,
  "edit.undo": Undo2, "edit.redo": Redo2, "edit.cut": Scissors, "edit.copy": Copy, "edit.paste": ClipboardPaste, "edit.paste-plain": ClipboardType,
  "edit.paste-special": ClipboardList, "edit.select-all": SquareDashed, "edit.delete": Trash2, "edit.find": Replace, "edit.duplicate": CopyPlus,
  "view.mode": Pencil, "view.comments": MessageSquare, "view.fullscreen": Maximize, "view.zoom": ZoomIn, "view.show": Eye, "view.freeze": PanelTop,
  "view.group": Group, "view.ruler": Ruler, "view.grid": Grid3x3, "view.watermark": Droplet, "view.slideshow": Play, "view.notes": StickyNote,
  "view.filmstrip": GalleryVertical, "view.presenter": Presentation,
  "insert.image": Image, "insert.table": Table, "insert.chart": ChartColumn, "insert.link": Link, "insert.comment": MessageSquarePlus,
  "insert.note": StickyNote, "insert.drawing": Shapes, "insert.shape": Shapes, "insert.equation": Pi, "insert.formula": Sigma, "insert.function": Sigma,
  "insert.line": Minus, "insert.divider": Minus, "insert.break": SeparatorHorizontal, "insert.toc": ListTree, "insert.checkbox": SquareCheck,
  "insert.dropdown": CircleChevronDown, "insert.rows": Rows3, "insert.columns": Columns3, "insert.cells": Plus, "insert.sheet": Plus,
  "insert.pivot": TableProperties, "insert.sparkline": ChartLine, "insert.video": Video, "insert.audio": Volume2, "insert.text": Type,
  "insert.slide": Plus, "insert.slide-numbers": Hash, "insert.blocks": LayoutTemplate, "insert.blocks.code": Code, "insert.bookmark": Bookmark, "insert.list": List,
  "insert.paragraph": Pilcrow, "insert.page": FilePlus, "insert.controls": TextCursorInput, "insert.page-elements": PanelTop,
  "insert.page-elements.number": Hash,
  "insert.footnote": Superscript, "insert.endnote": Superscript, "insert.diagram": Shapes, "insert.word-art": Type,
  "format.text": Bold, "format.text.bold": Bold, "format.text.italic": Italic, "format.text.underline": Underline,
  "format.text.strikethrough": Strikethrough, "format.text.superscript": Superscript, "format.text.subscript": Subscript,
  "format.text.size": TextSize,
  "format.align": AlignLeft, "format.align.left": AlignLeft, "format.align.center": AlignCenter,
  "format.align.right": AlignRight, "format.align.justify": AlignJustify,
  "format.align.indent": IndentIncrease, "format.align.outdent": IndentDecrease,
  "format.alignment": AlignLeft, "format.wrapping": WrapText, "format.rotation": RotateCw,
  "format.number": Hash, "format.merge": TableCellsMerge, "format.conditional": Paintbrush, "format.alternating": PaintBucket,
  "format.clear": RemoveFormatting, "format.borders": Grid2X2, "format.styles": Heading, "format.spacing": UnfoldVertical, "format.columns": Columns2,
  "format.lists": List, "format.lists.ordered": ListOrdered, "format.lists.bullet": List, "format.lists.check": ListChecks,
  "format.headers": PanelTop, "format.page-numbers": Hash, "format.orientation": RectangleVertical, "format.table": Table,
  "format.image": Image, "format.theme": Palette, "format.options": SlidersHorizontal,
  "data.sort-sheet": ArrowDownAZ, "data.sort-range": ArrowUpDown, "data.filter": ListFilter, "data.slicer": SlidersHorizontal, "data.protect": Lock,
  "data.named-ranges": Tag, "data.validation": ListChecks, "data.split": SquareSplitHorizontal,
  "tools.spelling": SpellCheck, "tools.word-count": WholeWord, "tools.translate.doc": Globe, "tools.translate.sheet": Globe, "tools.translate.slide": Globe,
  "tools.notifications": Bell, "tools.accessibility": Accessibility,
  "slide.new": Plus, "slide.duplicate": Copy, "slide.delete": Trash2, "slide.skip": EyeOff, "slide.move": MoveVertical, "slide.background": Image,
  "slide.layout": LayoutTemplate, "slide.transition": TransitionSlide, "slide.theme": Palette,
  "arrange.order": Layers, "arrange.align": AlignHorizontalJustifyCenter, "arrange.distribute": AlignHorizontalSpaceAround, "arrange.rotate": RotateRight,
  "arrange.group": Group, "arrange.ungroup": Ungroup,
  "help.docs": BookOpen, "help.shortcuts": Keyboard, "help.phoneFeatures": Smartphone,
};

export const menuIcon = (id: string): IconComponent | undefined => icons[id];
