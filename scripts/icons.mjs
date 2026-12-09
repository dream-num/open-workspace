// Writes platform/client-core/src/ui/icons/: the icons of the interface, taken from Material Symbols (outlined, weight 400), the
// icon family of the Google editors. Run `node scripts/icons.mjs` after changing the map below.
//
// Each export keeps the name the code already used for the icon, so the map reads "what the code calls it" to
// "which symbol draws it". A list of names means "the first one the package has".
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const map = {
  Archive: "archive", MoveToInbox: "move_to_inbox", Accessibility: "accessibility_new", Assistant: "smart_toy", Build: "build", ProgressActivity: "progress_activity", Send: "send", StopCircle: "stop_circle", TriangleAlert: "warning", AlignCenter: "format_align_center", AlignHorizontalJustifyCenter: "align_horizontal_center",
  AlignHorizontalSpaceAround: "horizontal_distribute", AlignJustify: "format_align_justify", AlignLeft: "format_align_left",
  AlignRight: "format_align_right", AlignVerticalJustifyCenter: "vertical_align_center", AlignVerticalJustifyEnd: "vertical_align_bottom",
  AlignVerticalJustifyStart: "vertical_align_top", ArrowDown: "arrow_downward", ArrowDownAZ: "sort_by_alpha", ArrowLeft: "arrow_back", ArrowRight: "arrow_right",
  ArrowUp: "arrow_upward", ArrowUpDown: "swap_vert", Baseline: "format_color_text", Bell: "notifications", Bold: "format_bold",
  BookOpen: "menu_book", Building: ["corporate_fare", "domain"], Users: "group", UserMinus: "person_remove", MailPlus: ["forward_to_inbox", "mail"], Bookmark: "bookmark", CalendarDays: "calendar_month", Contact: ["contacts", "contact_page"], AppWindow: "web", MessagesSquare: "chat", ChartColumn: ["insert_chart", "bar_chart"], ChartLine: "show_chart", Check: "check",
  ChevronDown: "keyboard_arrow_down", ChevronRight: "chevron_right", ChevronUp: "keyboard_arrow_up", ChevronsDownUp: "unfold_less",
  ChevronsUpDown: "unfold_more", CircleAlert: "error", CircleCheck: "check_circle", CircleCheckBig: "task_alt",
  CircleChevronDown: ["arrow_drop_down_circle", "expand_circle_down"], CircleHelp: "help", ClipboardList: "assignment",
  ClipboardPaste: "content_paste", ClipboardType: ["content_paste_go", "content_paste"], Clock3: "schedule", Cloud: "cloud",
  CloudCheck: "cloud_done", CloudUpload: "cloud_upload", Columns2: ["view_column_2", "view_week"], Columns3: "view_column",
  Copy: "content_copy", CopyPlus: "file_copy", DecimalsArrowLeft: "decimal_decrease", DecimalsArrowRight: "decimal_increase",
  DollarSign: "attach_money", Download: "download", Droplet: ["branding_watermark", "water_drop"], EllipsisVertical: "more_vert",
  ExternalLink: "open_in_new", Eye: "visibility", EyeOff: "visibility_off", File: ["draft", "insert_drive_file"], FileArchive: "folder_zip",
  FileAudio: "audio_file", FileCode: ["code_blocks", "code"], FileImage: "image", FilePlus: "note_add", FilePlus2: "post_add",
  FileSpreadsheet: "table", FileText: "description", FileType: ["picture_as_pdf", "description"], FileUp: "upload_file", FileVideo: "video_file", Folder: "folder", FolderClosed: "folder",
  FolderInput: "drive_file_move", FolderKanban: ["folder_special", "folder_shared"], FolderOpen: "folder_open", FolderPlus: "create_new_folder",
  FolderUp: "drive_folder_upload", GalleryVertical: ["view_day", "view_agenda"], Globe: "language", Grid2X2: "border_all",
  Grid3x3: "grid_on", Grip: "apps", Group: ["ad_group", "group_work"], HardDrive: ["hard_drive", "storage"], Hash: ["123", "tag"],
  Heading: ["format_h1", "title"], Highlighter: ["format_ink_highlighter", "border_color"], History: "history", House: "home", Image: "image",
  ImagePlus: "image", Import: ["place_item", "upload_file"], IndentDecrease: "format_indent_decrease", IndentIncrease: "format_indent_increase",
  Info: "info", Italic: "format_italic", Keyboard: "keyboard", Layers: ["flip_to_front", "layers"], LayoutGrid: "grid_view",
  LayoutTemplate: ["space_dashboard", "dashboard"], Link: "link", List: "format_list_bulleted", ListChecks: "checklist", ListFilter: "filter_list",
  ListOrdered: "format_list_numbered", ListTree: "toc", KeyRound: "key", Lock: "lock", LogOut: "logout", Mail: "mail", Maximize: "fullscreen", Menu: "menu", Monitor: "computer", Smartphone: "mobile",
  Merge: ["cell_merge", "merge_type"], MessageSquare: "comment", MessageSquareDiff: "rate_review", MessageSquarePlus: "add_comment",
  MessageSquareText: "chat", Minus: "remove", MousePointer2: ["arrow_selector_tool", "near_me"], MoveVertical: "swap_vert",
  PaintBucket: "format_color_fill", PaintRoller: "format_paint", Paintbrush: "brush", Palette: "palette", PanelTop: ["toolbar", "web_asset"],
  PenLine: ["drive_file_rename_outline", "edit"], Pencil: "edit", Percent: "percent", Pi: ["function", "functions"], Pilcrow: "format_paragraph",
  Play: "play_arrow", Plus: "add", Presentation: ["co_present", "slideshow"], Printer: "print", RectangleVertical: "crop_portrait", Redo2: "redo",
  RemoveFormatting: "format_clear", Replace: "find_replace", RotateCcw: ["restore_from_trash", "history"], RotateCw: ["text_rotation_angleup", "rotate_right"],
  RotateRight: "rotate_right", Rows3: "table_rows", Ruler: "straighten", Scissors: "content_cut", Search: "search",
  SeparatorHorizontal: ["insert_page_break", "horizontal_rule"], Settings: "settings", Shapes: ["shapes", "category"], ShieldCheck: "admin_panel_settings", Sigma: "functions",
  SlidersHorizontal: "tune", Sparkles: ["animation", "auto_awesome"], SpellCheck: "spellcheck", Square: ["shapes", "crop_square"],
  SquareCheck: "check_box", SquareDashed: "select_all", SquareSplitHorizontal: ["view_column_2", "vertical_split"], Star: "star",
  StarFilled: "star-fill", StickyNote: "sticky_note_2", Strikethrough: "strikethrough_s", Superscript: "superscript", Table: "table",
  TableCellsMerge: ["cell_merge", "merge_type"], TableProperties: ["pivot_table_chart", "table_rows"], Tag: "label",
  TextCursorInput: ["input", "text_fields"], Trash2: "delete", Type: "text_fields", Underline: "format_underlined", Undo2: "undo",
  UnfoldVertical: "format_line_spacing", Ungroup: ["ad_group_off", "ad_group"], UserPlus: "person_add", Video: "videocam", Volume2: "volume_up",
  WholeWord: ["match_word", "text_fields"], WrapText: "wrap_text", X: "close", ZoomIn: "zoom_in",
  RefreshCw: "refresh",
  // Chat (M1): its composer, messages and notifications.
  AtSign: "alternate_email", BellOff: "notifications_off", Code: "code", Paperclip: "attach_file", Reply: "reply", SmilePlus: "add_reaction",
  Smile: "mood", Upload: "upload", MessageCircleReply: "forum",
  Workflow: ["flowchart", "account_tree"], GitBranch: "call_split", Repeat: "repeat", ZoomOut: "zoom_out", Fit: "fit_screen", GripVertical: "drag_indicator",
  ChevronLeft: "chevron_left", VideoCall: "video_call", Phone: "call", PhoneOff: "call_end", SwitchCamera: "cameraswitch",
  MicOff: "mic_off", VideoOff: "videocam_off", ScreenShare: "present_to_all", Hand: "back_hand",
  ClosedCaption: "closed_caption",
  Mic: "mic", Stop: "stop", CirclePause: "pause_circle", FlaskConical: "science", Compass: "explore", Bolt: "bolt",
  ThumbUp: "thumb_up", ThumbDown: "thumb_down", Flag: "flag",
  Pin: ["keep", "push_pin"], PinOff: ["keep_off", "push_pin"],
};
/** Icons the code also draws solid, as a folder in a list is. */
const solid = ["Folder", "FolderClosed"];

const require = createRequire(import.meta.url);
const root = join(dirname(require.resolve("@material-symbols/svg-400/package.json")), "outlined");
const path = (name) => {
  const file = join(root, `${name}.svg`);
  return existsSync(file) ? readFileSync(file, "utf8").match(/ d="([^"]+)"/)?.[1] : undefined;
};
// One module per icon and an index that re-exports them: a bundler then gives each page only the icons it draws.
const folder = new URL("../platform/client-core/src/ui/icons/", import.meta.url);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
const banner = "// Generated by scripts/icons.mjs from @material-symbols/svg-400 (Apache-2.0). Do not edit: change the map there.\n";
const names = [];
const missing = [];
// Two names that differ only in case would be one file on a Mac.
const clash = Object.keys(map).find((name, index, all) => all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) !== index);
if (clash) throw new Error(`Two icons are named ${clash} apart from their case.`);
for (const [name, wanted] of Object.entries(map)) {
  const symbol = [wanted].flat().find((candidate) => path(candidate));
  if (!symbol) { missing.push(name); continue; }
  const fill = solid.includes(name) ? path(`${symbol}-fill`) : undefined;
  writeFileSync(new URL(`${name}.ts`, folder), `${banner}import { symbol } from "../symbol";\n\n/** ${symbol} */\n`
    + `export const ${name} = /*#__PURE__*/ symbol(${JSON.stringify(path(symbol))}${fill ? `, ${JSON.stringify(fill)}` : ""});\n`);
  names.push(name);
}
if (missing.length) throw new Error(`No symbol found for: ${missing.join(", ")}`);
writeFileSync(new URL("index.ts", folder), banner + names.map((name) => `export { ${name} } from "./${name}";`).join("\n") + "\n");
console.log(`${names.length} icons written to platform/client-core/src/ui/icons/`);
