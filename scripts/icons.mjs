// Writes platform/client-core/src/ui/icons/: the icons of the interface, taken from Google Material Symbols
// (Outlined, weight 400) with true optical sizes (opsz=20 for <=20px, opsz=24 for 21..39px, opsz=48 for >=40px)
// and FILL=1 solid paths for navigation active states, folders, toggles, and product marks.
// Run `node scripts/icons.mjs` after changing the map below.
//
// Each export keeps the name the code already used for the icon, so the map reads "what the code calls it" to
// "which symbol draws it". A list of names means "the first one available".
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const map = {
  AutoAwesome: ["auto_awesome-fill", "diamond_shine-fill"],
  Moon: "bedtime",
  ArrowOutward: "arrow_outward", BlurOn: "blur_on", Pause: "pause", PictureInPicture: "picture_in_picture_alt", Rectangle: "rectangle", ScreenRecord: "screen_record",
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
  Copy: "content_copy", CopyPlus: "file_copy", Dataset: "dataset", DecimalsArrowLeft: "decimal_decrease", DecimalsArrowRight: "decimal_increase",
  DollarSign: "attach_money", Download: "download", Droplet: ["branding_watermark", "water_drop"], Ellipsis: "more_horiz", EllipsisVertical: "more_vert",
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
  ListOrdered: "format_list_numbered", ListTree: "toc", KeyRound: "key", Lock: "lock", LockOpen: "lock_open", Crop: "crop", Rotate90Ccw: "rotate_90_degrees_ccw", LogOut: "logout", Mail: "mail", MailOpen: "drafts", Maximize: "fullscreen", Minimize: "fullscreen_exit", Menu: "menu", Monitor: "computer", Smartphone: "mobile",
  Block: "block", MarkChatRead: "mark_chat_read", MarkChatUnread: "mark_chat_unread",
  Merge: ["cell_merge", "merge_type"], MessageSquare: "comment", MessageSquareDiff: "rate_review", MessageSquarePlus: "add_comment",
  MessageSquareText: "chat", Minus: "remove", MousePointer2: ["arrow_selector_tool", "near_me"], MoveVertical: "swap_vert",
  PaintBucket: "format_color_fill", PaintRoller: "format_paint", Paintbrush: "brush", Palette: "palette", PanelTop: ["toolbar", "web_asset"],
  PenLine: ["drive_file_rename_outline", "edit"], Pencil: "edit", Percent: "percent", Pi: ["function", "functions"], Pilcrow: "format_paragraph",
  Play: "play_arrow", Plus: "add", Presentation: ["co_present", "slideshow"], Printer: "print", RectangleVertical: "crop_portrait", Redo2: "redo",
  RemoveFormatting: "format_clear", Replace: "find_replace", RotateCcw: ["restore_from_trash", "history"], RotateCw: ["text_rotation_angleup", "rotate_right"],
  RotateRight: "rotate_right", Rows3: "table_rows", Ruler: "straighten", Scissors: "content_cut", Search: "search",
  SeparatorHorizontal: ["insert_page_break", "horizontal_rule"], Settings: "settings", Shapes: ["shapes", "category"], Sheet: "table_chart", ShieldCheck: "admin_panel_settings", Sigma: "functions",
  SlidersHorizontal: "tune", Slideshow: "slideshow", Sparkles: "auto_awesome", SpellCheck: "spellcheck", Square: ["shapes", "crop_square"],
  SquareCheck: "check_box", SquareDashed: "select_all", SquareSplitHorizontal: ["view_column_2", "vertical_split"], Star: "star",
  StarFilled: "star-fill", StickyNote: "sticky_note_2", Strikethrough: "strikethrough_s", Subscript: "subscript", Superscript: "superscript", Table: "table",
  TableCellsMerge: ["cell_merge", "merge_type"], TableProperties: ["pivot_table_chart", "table_rows"], Tag: "label",
  TextCursorInput: ["input", "text_fields"], TextSize: ["format_size", "text_fields"], TransitionSlide: "transition_slide", Trash2: "delete", Type: "text_fields", Underline: "format_underlined", Undo2: "undo",
  UnfoldVertical: "format_line_spacing", Ungroup: ["ad_group_off", "ad_group"], UserPlus: "person_add", Video: "videocam", Volume2: "volume_up",
  WholeWord: ["match_word", "text_fields"], WrapText: "wrap_text", X: "close", ZoomIn: "zoom_in",
  RefreshCw: "refresh",
  // Chat (M1): its composer, messages and notifications.
  AtSign: "alternate_email", BellOff: "notifications_off", FormatQuote: "format_quote", Code: "code", Paperclip: "attach_file", Reply: "reply", SmilePlus: "add_reaction",
  Smile: "mood", Upload: "upload", MessageCircleReply: "forum",
  Workflow: ["flowchart", "account_tree"], ConversionPath: "conversion_path", GitBranch: "call_split", Repeat: "repeat", ZoomOut: "zoom_out", Fit: "fit_screen", GripVertical: "drag_indicator",
  ChevronLeft: "chevron_left", VideoCall: "video_call", Phone: "call", Headphones: "headphones", PhoneOff: "call_end", SwitchCamera: "cameraswitch",
  MicOff: "mic_off", VideoOff: "videocam_off", ScreenShare: "present_to_all", Hand: "back_hand",
  ClosedCaption: "closed_caption",
  Mic: "mic", SpeechToText: "voice_chat", Stop: "stop", CirclePause: "pause_circle", FlaskConical: "science", Compass: "explore", Bolt: "bolt",
  ThumbUp: "thumb_up", ThumbDown: "thumb_down", Heart: "favorite", Flag: "flag",
  Pin: ["keep", "push_pin"], PinOff: ["keep_off", "push_pin"],
  Target: "target", FactCheck: "fact_check", Share2: "share", Radar: "radar", SupportAgent: "support_agent",
  // Editor submenu icons aligned with Google Docs/Sheets/Slides.
  Translate: "translate", PageHeader: ["page_header", "toolbar"], PageFooter: ["page_footer", "dock_to_bottom"],
  Heading2: "format_h2", Heading3: "format_h3", Heading4: "format_h4", Heading5: "format_h5",
  TitleIcon: "title", FormatSize: "format_size",
  AddRowAbove: "add_row_above", AddRowBelow: "add_row_below", AddColumnLeft: "add_column_left", AddColumnRight: "add_column_right",
  Subtitles: "subtitles", Article: "article", BookmarkAdd: "bookmark_add",
  FlipToBack: "flip_to_back", MoveUp: "move_up", MoveDown: "move_down", Rotate90Cw: "rotate_90_degrees_cw", Flip: "flip",
  AlignHorizontalLeft: "align_horizontal_left", AlignHorizontalRight: "align_horizontal_right", AlignVerticalSpaceAround: "vertical_distribute",
  TextOverflow: "format_text_overflow", TextClip: "format_text_clip",
  TextRotateUp: "text_rotate_up", TextRotationDown: "text_rotation_down", TextRotationNone: "text_rotation_none",
  DriveAdd: ["add_to_drive", "hard_drive"],
  CenterFocus: "filter_center_focus",
};

/**
 * Icons that also ship FILL=1 solid paths (for Material 3 active navigation states, folders, bookmarks/stars/pins,
 * toggle controls, status indicators, and product/file-type marks).
 */
const solid = new Set([
  "AppWindow", "Archive", "Assistant", "Bell", "BellOff", "Bolt", "BookOpen", "Bookmark", "Building",
  "CalendarDays", "CircleAlert", "CircleCheck", "CircleCheckBig", "CircleHelp", "CirclePause", "ClipboardList",
  "Clock3", "ClosedCaption", "Cloud", "CloudCheck", "CloudUpload", "Compass", "Contact", "ConversionPath", "Dataset", "Eye", "EyeOff", "FactCheck",
  "File", "FileArchive", "FileAudio", "FileCode", "FileImage", "FileSpreadsheet", "FileText", "FileType", "FileVideo",
  "Flag", "Folder", "FolderClosed", "FolderKanban", "FolderOpen", "Hand", "HardDrive", "Heart", "House", "Info", "KeyRound",
  "Layers", "LayoutGrid", "ListChecks", "Lock", "Mail", "MessageCircleReply", "MessageSquare", "MessageSquareText",
  "MessagesSquare", "Mic", "MicOff", "Moon", "MoveToInbox", "Pin", "PinOff", "Play", "Presentation", "Send", "Settings",
  "Shapes", "Sheet", "ShieldCheck", "Slideshow", "Sparkles", "SquareCheck", "Star", "StickyNote", "Stop", "StopCircle",
  "TableProperties", "Tag", "Target", "ThumbDown", "ThumbUp", "Trash2", "TriangleAlert", "Users", "Video", "VideoCall", "VideoOff",
  "Workflow",
]);

/** Icons rendered at >= 40px (empty states, hero marks, thumbnails) that benefit from dedicated opsz=48 geometry. */
const large = new Set([
  "AppWindow", "Assistant", "Bell", "BookOpen", "Building", "CalendarDays", "CircleAlert", "CircleCheck",
  "CircleCheckBig", "ClipboardList", "Cloud", "CloudUpload", "Contact", "Dataset", "File", "FileArchive",
  "FileAudio", "FileCode", "FileImage", "FileSpreadsheet", "FileText", "FileType", "FileVideo", "Folder",
  "FolderClosed", "FolderKanban", "FolderOpen", "HardDrive", "House", "Info", "ListChecks", "Lock", "Mail",
  "MessagesSquare", "Presentation", "Search", "Settings", "Sheet", "ShieldCheck", "Slideshow", "Star",
  "TableProperties", "Target", "Trash2", "TriangleAlert", "Users", "Video", "Workflow",
]);

const require = createRequire(import.meta.url);
const localRoot = join(dirname(require.resolve("@material-symbols/svg-400/package.json")), "outlined");
const localPath = (name) => {
  const file = join(localRoot, `${name}.svg`);
  return existsSync(file) ? readFileSync(file, "utf8").match(/ d="([^"]+)"/)?.[1] : undefined;
};

const CDN = "https://fonts.gstatic.com/s/i/short-term/release/materialsymbolsoutlined";
const offline = process.argv.includes("--offline");
const cache = new Map();

async function fetchPath(symbolName, variant, px) {
  const key = `${symbolName}/${variant}/${px}`;
  if (cache.has(key)) return cache.get(key);
  if (offline) {
    const localName = variant === "fill1" ? `${symbolName}-fill` : symbolName;
    const d = localPath(localName);
    cache.set(key, d);
    return d;
  }
  const url = `${CDN}/${symbolName}/${variant}/${px}px.svg`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url);
      if (response.status === 404) { cache.set(key, undefined); return undefined; }
      if (response.ok) {
        const svg = await response.text();
        const d = svg.match(/ d="([^"]+)"/)?.[1];
        cache.set(key, d);
        return d;
      }
    } catch {
      // Retry transient network errors before falling back to local opsz=48 SVG.
    }
  }
  const localName = variant === "fill1" ? `${symbolName}-fill` : symbolName;
  const fallback = localPath(localName);
  cache.set(key, fallback);
  return fallback;
}

async function resolveIcon(name, wanted) {
  const candidates = [wanted].flat();
  for (const raw of candidates) {
    const isForcedFill = raw.endsWith("-fill");
    const base = isForcedFill ? raw.slice(0, -5) : raw;
    const variant = isForcedFill ? "fill1" : "default";
    const [d20, d24] = await Promise.all([
      fetchPath(base, variant, 20),
      fetchPath(base, variant, 24),
    ]);
    if (!d20 && !d24) continue;
    const resolvedD20 = d20 ?? d24;
    const resolvedD24 = d24 ?? d20;
    const d48 = large.has(name) ? (localPath(raw) ?? await fetchPath(base, variant, 48)) : undefined;
    let f20;
    let f24;
    if (!isForcedFill && solid.has(name)) {
      const [fill20, fill24] = await Promise.all([
        fetchPath(base, "fill1", 20),
        fetchPath(base, "fill1", 24),
      ]);
      f20 = fill20 && fill20 !== resolvedD20 ? fill20 : undefined;
      f24 = fill24 && fill24 !== resolvedD24 ? fill24 : undefined;
    }
    return {
      symbol: raw,
      d20: resolvedD20,
      d24: resolvedD24,
      ...(d48 && d48 !== resolvedD24 ? { d48 } : {}),
      ...(f20 ? { f20 } : {}),
      ...(f24 ? { f24 } : {}),
      usedFallback: !d20 || !d24,
    };
  }
  return undefined;
}

// Two names that differ only in case would collide on case-insensitive filesystems (macOS).
const clash = Object.keys(map).find((name, index, all) => all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) !== index);
if (clash) throw new Error(`Two icons are named ${clash} apart from their case.`);

const entries = Object.entries(map);
const results = new Array(entries.length);
const CONCURRENCY = 20;
let cursor = 0;

async function worker() {
  while (cursor < entries.length) {
    const idx = cursor++;
    const [name, wanted] = entries[idx];
    results[idx] = { name, data: await resolveIcon(name, wanted) };
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const missing = results.filter((entry) => !entry.data).map((entry) => entry.name);
if (missing.length) throw new Error(`No symbol found for: ${missing.join(", ")}`);

// One module per icon and an index that re-exports them: a bundler gives each page only the icons it draws.
const folder = new URL("../platform/client-core/src/ui/icons/", import.meta.url);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
const banner = "// Generated by scripts/icons.mjs from Google Material Symbols Outlined (Apache-2.0, wght=400, opsz=20/24/48). Do not edit: change the map there.\n";

let solidCount = 0;
let fallbackCount = 0;
for (const { name, data } of results) {
  if (data.f20 || data.f24) solidCount++;
  if (data.usedFallback) fallbackCount++;
  const payload = {
    name,
    d20: data.d20,
    d24: data.d24,
    ...(data.d48 ? { d48: data.d48 } : {}),
    ...(data.f20 ? { f20: data.f20 } : {}),
    ...(data.f24 ? { f24: data.f24 } : {}),
  };
  writeFileSync(
    new URL(`${name}.ts`, folder),
    `${banner}import { symbol } from "../symbol";\n\n/** ${data.symbol} */\n`
      + `export const ${name} = /*#__PURE__*/ symbol(${JSON.stringify(payload)});\n`,
  );
}

writeFileSync(
  new URL("index.ts", folder),
  banner + results.map(({ name }) => `export { ${name} } from "./${name}";`).join("\n") + "\n",
);
console.log(`${results.length} icons written to platform/client-core/src/ui/icons/ (${solidCount} with FILL=1 variants, ${fallbackCount} opsz fallbacks)`);
