import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, CircleCheck, CircleHelp, Clock3, Cloud, Copy, Download,
  EllipsisVertical, ExternalLink, Eye, FileAudio, FileImage, FileUp, FileVideo, Folder, FolderInput, FolderKanban,
  FolderPlus, FolderUp, Grip, HardDrive, House, Info, LayoutGrid, List, Menu as MenuIcon, Pencil, RotateCcw, Search,
  Settings, Star, Trash2, X,
  StarFilled,
  ArrowRight,
} from "../ui/icons";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Cover } from "../covers";
import { readPreference, usePreference, writePreference } from "../home/preferences";
import { HelpDialog, SettingsDialog } from "../home/dialogs";
import { Thumbnail } from "../home/Thumbnail";
import { useLocale, useT } from "../i18n";
import { ancestry, formatBytes, formatWhen, isContainer, isOffice, isTrashed, kinds, officeKinds, type OfficeKind,
  type WorkspaceFile } from "../model";
import { serverStatus } from "../server";
import { download, errorText, FileDialog, filePath, format, ProductIcon, type Action, NewMark } from "../shell";
import { createFile, createFromUpload, deleteFile, duplicateFile, readContent, updateFile } from "../storage";
import { convertsOnUpload, editorsFor, extension, imageThumbnail, uploadIcon, uploadTone, videoThumbnail, viewerFor } from "./files";
import "./drive.css";

/** The pages of Drive that list files. `folder` and `project` show what one container holds. */
export const drivePages = {
  "": "Home", files: "My files", projects: "Projects", recent: "Recent", starred: "Starred", trash: "Trash", storage: "Storage",
} as const;

const navigation = [
  [{ page: "", icon: House }, { page: "projects", icon: FolderKanban }],
  [{ page: "files", icon: HardDrive }],
  [{ page: "recent", icon: Clock3 }, { page: "starred", icon: Star }],
  [{ page: "trash", icon: Trash2 }, { page: "storage", icon: Cloud }],
] as const;

const DAY = 86_400_000;
/** The data type of a drag that carries files of this workspace, as opposed to files from the desktop. */
const DRAG_TYPE = "application/x-open-workspace-files";
/** The small filled triangle the reference product puts on its dropdown buttons. */
const Caret = () => <svg className="dr-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg>;
type T = (text: string) => string;

/* ----------------------------------------------------------------------------------------------------------------
 * Menus. One floating menu is open at a time; it is placed at a point and kept inside the window.
 * ------------------------------------------------------------------------------------------------------------- */

interface Item {
  id: string; label: string; icon?: ReactNode; shortcut?: string; checked?: boolean; disabled?: boolean; title?: string;
  run?: () => unknown; children?: Entry[];
}
type Entry = Item | "separator";
/** `wide` is the 320px menu of New and of a file; filter and sort menus take the width of their entries. */
interface OpenMenu { x: number; y: number; entries: Entry[]; label: string; wide?: boolean }

function MenuList({ entries, close, label }: { entries: Entry[]; close: () => void; label: string }) {
  const [open, setOpen] = useState<string>();
  return <ul className="dr-menu" role="menu" aria-label={label}>
    {entries.map((entry, index) => entry === "separator" ? <li key={index} role="separator"/> :
      <li key={entry.id} role="none" onMouseEnter={() => setOpen(entry.children && !entry.disabled ? entry.id : undefined)}>
        <button type="button" role={entry.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={entry.checked}
          disabled={entry.disabled} title={entry.title} aria-haspopup={entry.children ? "menu" : undefined} aria-keyshortcuts={entry.shortcut}
          aria-expanded={entry.children ? open === entry.id : undefined}
          onClick={() => { if (entry.children) setOpen(entry.id); else { close(); void entry.run?.(); } }}
          onKeyDown={(event) => { if (entry.children && event.key === "ArrowRight") { event.stopPropagation(); setOpen(entry.id); } }}>
          <span className="dr-menu-icon" aria-hidden>{entry.checked ? <Check size={20}/> : entry.icon}</span>
          <span className="dr-menu-label">{entry.label}</span>
          {entry.shortcut && <kbd aria-hidden>{entry.shortcut}</kbd>}
          {entry.children && <ArrowRight size={20} className="dr-menu-arrow" aria-hidden/>}
        </button>
        {entry.children && open === entry.id && <div className="dr-submenu">
          <MenuList entries={entry.children} close={close} label={entry.label}/></div>}
      </li>)}
  </ul>;
}

function FloatingMenu({ menu, onClose }: { menu: OpenMenu; onClose: () => void }) {
  const layer = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: menu.x, top: menu.y, flip: false });
  useLayoutEffect(() => {
    const box = layer.current!.getBoundingClientRect();
    const left = Math.max(8, Math.min(menu.x, document.documentElement.clientWidth - box.width - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - box.height - 8));
    // A submenu opens to the left when there is no room for it on the right.
    setPlace({ left, top, flip: left + box.width * 2 > document.documentElement.clientWidth });
    layer.current!.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [menu]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!layer.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", onClose);
    return () => { window.removeEventListener("pointerdown", outside, true); window.removeEventListener("resize", onClose); };
  }, [onClose]);
  function keys(event: ReactKeyboardEvent) {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const list = (document.activeElement as HTMLElement | null)?.closest("ul") ?? layer.current!.querySelector("ul")!;
    const items = Array.from(list.querySelectorAll<HTMLElement>(":scope > li > button:not(:disabled)"));
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  }
  return <div ref={layer} className={`dr-menu-layer ${place.flip ? "flip" : ""} ${menu.wide ? "wide" : ""}`} style={{ left: place.left, top: place.top }} onKeyDown={keys}
    onContextMenu={(event) => event.preventDefault()}>
    <MenuList entries={menu.entries} close={onClose} label={menu.label}/>
  </div>;
}

/* ----------------------------------------------------------------------------------------------------------------
 * Files: icons, type and date filters, sorting
 * ------------------------------------------------------------------------------------------------------------- */

/** The 16px mark of a file: the product for an editor file, the type for an uploaded one, a folder otherwise. */
function FileMark({ file, size = 16 }: { file: WorkspaceFile; size?: number }) {
  if (isOffice(file.kind)) return <ProductIcon kind={file.kind} size={size}/>;
  if (file.kind === "upload") {
    const Icon = uploadIcon(file);
    return <Icon size={size} strokeWidth={2} className={`dr-mark tone-${uploadTone(file)}`} aria-hidden/>;
  }
  const Icon = file.kind === "project" ? FolderKanban : Folder;
  return <Icon size={size} className="dr-mark dr-mark-folder" fill={file.kind === "folder" ? "currentColor" : "none"} aria-hidden/>;
}

/** "PNG image" for an uploaded picture, the product's file name otherwise. */
export function typeLabel(file: WorkspaceFile, t: T) {
  if (file.kind !== "upload") return t(kinds[file.kind].label);
  const suffix = extension(file.name).toUpperCase();
  const viewer = viewerFor(file);
  const noun = viewer === "image" ? "image" : viewer === "video" ? "video" : viewer === "audio" ? "audio" : "file";
  return suffix ? `${suffix} ${t(noun)}` : t("File");
}

const typeFilters = [...officeKinds, "image", "video", "audio", "folder"] as const;
type TypeFilter = (typeof typeFilters)[number];
const typeNames: Record<TypeFilter, string> = {
  ...Object.fromEntries(officeKinds.map((kind) => [kind, kinds[kind].plural])) as Record<OfficeKind, string>,
  image: "Photos & images", video: "Videos", audio: "Audio", folder: "Folders",
};

function matchesType(file: WorkspaceFile, type: TypeFilter) {
  if (type === "folder") return isContainer(file.kind);
  // An uploaded PDF counts as a PDF, as it does in the reference product's type filter.
  if (type === "pdf") return file.kind === "pdf" || file.kind === "upload" && viewerFor(file) === "pdf";
  if (type === "image" || type === "video" || type === "audio") return file.kind === "upload" && viewerFor(file) === type;
  return file.kind === type;
}

const dateFilters = ["today", "week", "month", "year", "lastYear"] as const;
type DateFilter = (typeof dateFilters)[number];

function dateRange(filter: DateFilter): [number, number] {
  const today = new Date().setHours(0, 0, 0, 0);
  const year = new Date().getFullYear();
  if (filter === "today") return [today, Infinity];
  if (filter === "week") return [today - 7 * DAY, Infinity];
  if (filter === "month") return [today - 30 * DAY, Infinity];
  return filter === "year" ? [new Date(year, 0, 1).getTime(), Infinity] : [new Date(year - 1, 0, 1).getTime(), new Date(year, 0, 1).getTime()];
}

function dateName(filter: DateFilter, t: T) {
  const year = new Date().getFullYear();
  return filter === "today" ? t("Today") : filter === "week" ? t("Last 7 days") : filter === "month" ? t("Last 30 days")
    : t(filter === "year" ? "This year ({0})" : "Last year ({0})").replace("{0}", String(filter === "year" ? year : year - 1));
}

const sortKeys = { name: "Name", modified: "Date modified", opened: "Date opened" } as const;
type SortKey = keyof typeof sortKeys;

/** Activity grouped the way the reference product groups Recent. */
function groupByDay(files: WorkspaceFile[], time: (file: WorkspaceFile) => number) {
  const today = new Date().setHours(0, 0, 0, 0);
  const sections = [
    { label: "Today", from: today }, { label: "Yesterday", from: today - DAY }, { label: "Previous 7 days", from: today - 7 * DAY },
    { label: "Previous 30 days", from: today - 30 * DAY }, { label: "Earlier", from: -Infinity },
  ].map((section) => ({ ...section, files: [] as WorkspaceFile[] }));
  for (const file of files) sections.find((section) => time(file) >= section.from)?.files.push(file);
  return sections.filter((section) => section.files.length);
}

/** What the browser reports about this origin's storage, the nearest thing a local workspace has to a quota. */
function useStorageEstimate(files: WorkspaceFile[]) {
  const [estimate, setEstimate] = useState<{ usage: number; quota: number }>();
  useEffect(() => {
    let live = true;
    void navigator.storage?.estimate?.().then(({ usage = 0, quota = 0 }) => { if (live) setEstimate({ usage, quota }); }).catch(() => {});
    return () => { live = false; };
  }, [files]);
  return estimate;
}

const formatSize = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : formatBytes(bytes);

/* ----------------------------------------------------------------------------------------------------------------
 * The page
 * ------------------------------------------------------------------------------------------------------------- */

export function Drive({ route, files }: { route: string; files: WorkspaceFile[] }) {
  const t = useT();
  const locale = useLocale();
  const [, page = "", id] = route.split("/");
  const [query, setQuery] = useState("");
  const [type, setType] = useState<TypeFilter>();
  const [modified, setModified] = useState<DateFilter>();
  const [sort, setSort] = useState<{ key: SortKey; reverse: boolean }>({ key: "name", reverse: false });
  const [selection, setSelection] = useState<string[]>([]);
  const [menu, setMenu] = useState<OpenMenu>();
  const [action, setAction] = useState<Action>();
  const [details, setDetails] = useState<WorkspaceFile>();
  const [dialog, setDialog] = useState<"settings" | "help">();
  const [notice, setNotice] = useState<{ text: string; undo?: () => Promise<unknown> }>();
  const [error, setError] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [suggestions, setSuggestions] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const view = usePreference("view") === "list" ? "list" : "grid";
  const estimate = useStorageEstimate(files);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const anchor = useRef<string | undefined>(undefined);

  // A folder or a project page lists what the container holds; both are addressed by the container's ID.
  const inside = page === "folder" || page === "project";
  const here = inside ? files.find((file) => file.id === id && isContainer(file.kind) && !isTrashed(files, file)) : undefined;
  const parents = here ? ancestry(files, here) : [];
  const parentId = here?.id ?? null;
  const project = here ? [...parents, here].find((file) => file.kind === "project") : undefined;
  const projects = files.filter((file) => file.kind === "project" && !isTrashed(files, file))
    .sort((left, right) => left.name.localeCompare(right.name));
  const trash = page === "trash";
  const searching = Boolean(query.trim());
  const home = page === "" && !searching;

  useEffect(() => {
    setQuery(""); setType(undefined); setModified(undefined); setSelection([]); setMenu(undefined); setNavOpen(false);
    setSort({ key: "name", reverse: false });
  }, [route]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), notice.undo ? 6000 : 3300);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function perform(operation: () => Promise<unknown>, message?: string, undo?: () => Promise<unknown>) {
    setError("");
    try { await operation(); if (message) setNotice({ text: message, undo }); } catch (error) { setError(errorText(error)); }
  }
  const open = (file: WorkspaceFile) => { window.location.hash = filePath(file); };

  /* ---- what is listed ---- */
  const live = files.filter((file) => !isTrashed(files, file));
  const needle = query.trim().toLowerCase();
  const range = modified && dateRange(modified);
  const listed = (trash ? files.filter((file) => file.trashedAt && !ancestry(files, file).some((parent) => parent.trashedAt)) : live)
    .filter((file) => {
      if (type && !matchesType(file, type)) return false;
      if (range && !(file.modifiedAt >= range[0] && file.modifiedAt < range[1])) return false;
      if (searching) return file.name.toLowerCase().includes(needle);
      if (trash) return true;
      if (page === "projects") return file.kind === "project";
      if (page === "recent") return Boolean(file.openedAt) && !isContainer(file.kind);
      if (page === "starred") return Boolean(file.starred);
      if (page === "storage") return file.kind === "upload";
      if (page === "") return !isContainer(file.kind);
      // Projects have their own page; My files lists everything else at the top level.
      return file.parentId === parentId && (inside || file.kind !== "project");
    });
  const byName = (left: WorkspaceFile, right: WorkspaceFile) => left.name.localeCompare(right.name, locale, { numeric: true });
  const activity = (file: WorkspaceFile) => Math.max(file.openedAt ?? 0, file.modifiedAt);
  const fixedOrder = home ? (left: WorkspaceFile, right: WorkspaceFile) => activity(right) - activity(left)
    : page === "recent" && !searching ? (left: WorkspaceFile, right: WorkspaceFile) => (right.openedAt ?? 0) - (left.openedAt ?? 0)
      : trash ? (left: WorkspaceFile, right: WorkspaceFile) => (right.trashedAt ?? 0) - (left.trashedAt ?? 0)
        : page === "storage" && !searching ? (left: WorkspaceFile, right: WorkspaceFile) => (right.size ?? 0) - (left.size ?? 0) : undefined;
  const chosen = sort.key === "name" ? byName
    : (left: WorkspaceFile, right: WorkspaceFile) => (sort.key === "opened" ? (right.openedAt ?? 0) - (left.openedAt ?? 0) : right.modifiedAt - left.modifiedAt) || byName(left, right);
  const displayed = [...listed].sort(fixedOrder ?? ((left, right) =>
    Number(isContainer(right.kind)) - Number(isContainer(left.kind)) || (sort.reverse ? -1 : 1) * chosen(left, right)));
  // Home shows a first screenful of suggestions and the rest on request.
  const shown = home && !showAll ? displayed.slice(0, 14) : displayed;
  const containers = fixedOrder ? [] : shown.filter((file) => isContainer(file.kind));
  const plain = fixedOrder ? shown : shown.filter((file) => !isContainer(file.kind));
  const order = [...containers, ...plain];
  const picked = order.filter((file) => selection.includes(file.id));
  const sortable = !fixedOrder;

  /* ---- operations ---- */
  function create(kind: OfficeKind) {
    return perform(async () => open(await createFile(kind, parentId, { name: t(kinds[kind].title) })));
  }
  async function upload(uploads: File[], paths?: Map<File, string[]>) {
    // Converting needs the workspace server when the file opens, so without it the files are kept as they are.
    const convert = readPreference("convert-uploads") === "on" && uploads.some((blob) => convertsOnUpload(blob.name))
      && Boolean((await serverStatus(true))?.ok);
    const folders = new Map<string, string | null>([["", parentId]]);
    for (const blob of uploads) {
      // A folder upload recreates the folders of the files' relative paths under the current location.
      let location = "";
      for (const segment of paths?.get(blob) ?? []) {
        const next = `${location}/${segment}`;
        if (!folders.has(next)) folders.set(next, (await createFile("folder", folders.get(location)!, { name: segment })).id);
        location = next;
      }
      const target = folders.get(location)!;
      const editor = convert ? convertsOnUpload(blob.name) : undefined;
      if (editor) await createFile(editor, target, { name: blob.name.replace(/\.[^.]+$/, "") || blob.name, blob, importName: blob.name });
      else {
        const viewer = viewerFor({ name: blob.name, mediaType: blob.type });
        await createFile("upload", target, { name: blob.name, blob,
          preview: viewer === "image" ? await imageThumbnail(blob) : viewer === "video" ? await videoThumbnail(blob) : undefined });
      }
    }
  }
  function receive(list: FileList | null, folder = false) {
    const uploads = Array.from(list ?? []).filter((file) => !file.name.startsWith("."));
    if (!uploads.length) return;
    const paths = folder ? new Map(uploads.map((file) => [file, file.webkitRelativePath.split("/").slice(0, -1)])) : undefined;
    void perform(() => upload(uploads, paths),
      uploads.length === 1 ? t("File uploaded") : t("{0} files uploaded").replace("{0}", String(uploads.length)));
  }
  function openWith(file: WorkspaceFile, kind: OfficeKind) {
    return perform(async () => {
      if (!(await serverStatus(true))?.ok) throw new Error(t("Start the workspace server (pnpm server) to use this"));
      open(await createFromUpload(file.id, kind));
    });
  }
  function save(file: WorkspaceFile) {
    return perform(async () => {
      const content = await readContent(file.id);
      if (content instanceof Blob) download(content, file.importName ?? file.name);
      else if (content === undefined) throw new Error(t("This file has no saved content yet. Open it once first."));
      // An editor file leaves Drive as its Univer snapshot, the format File › Download offers in the editor.
      else download(new Blob([JSON.stringify({ sdk: "1.5.2", kind: file.kind, name: file.name, data: content }, null, 2)],
        { type: "application/json" }), `${file.name}.univer.json`);
    });
  }
  function moveToTrash(targets: WorkspaceFile[]) {
    const at = Date.now();
    setSelection([]);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { trashedAt: at }); },
      targets.length === 1 ? t(isContainer(targets[0].kind) ? "Folder moved to trash" : "File moved to trash")
        : t("{0} items moved to trash").replace("{0}", String(targets.length)),
      async () => { for (const file of targets) await updateFile(file.id, { trashedAt: undefined }); });
  }
  function restore(targets: WorkspaceFile[]) {
    setSelection([]);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { trashedAt: undefined }); },
      targets.length === 1 ? t("File restored") : t("{0} items restored").replace("{0}", String(targets.length)));
  }
  function star(targets: WorkspaceFile[]) {
    const starred = !targets.every((file) => file.starred);
    return perform(async () => { for (const file of targets) await updateFile(file.id, { starred }); },
      t(starred ? "Added to starred" : "Removed from starred"));
  }
  const moving = useRef<WorkspaceFile[]>([]);
  async function submit(value: string) {
    if (!action) return;
    if (action.type === "folder") {
      await createFile("folder", parentId, { name: value });
      setNotice({ text: t("Folder created") });
    } else if (action.type === "project") {
      open(await createFile("project", null, { name: value }));
      setNotice({ text: t("Project created") });
    } else if (action.type === "name") {
      await updateFile(action.file.id, { name: value });
    } else if (action.type === "move") {
      for (const file of moving.current) await updateFile(file.id, { parentId: value || null });
      setSelection([]);
      setNotice({ text: moving.current.length === 1 ? t("File moved") : t("{0} items moved").replace("{0}", String(moving.current.length)) });
    } else if (action.type === "purge") {
      for (const file of action.files) await deleteFile(file.id);
      setSelection([]);
      setNotice({ text: action.files.length === 1 ? t("File deleted") : t("{0} items deleted forever").replace("{0}", String(action.files.length)) });
    }
  }
  const startMove = (targets: WorkspaceFile[]) => { moving.current = targets; setAction({ type: "move", files: targets }); };

  /* ---- dragging files onto a folder, a project or a place in the side column ---- */
  const [dropOn, setDropOn] = useState<string>();
  /** Makes an element accept dragged files and move them into `destination`; `null` is the top of My files. */
  const dropTarget = (key: string, destination: string | null) => ({
    onDragOver: (event: ReactDragEvent) => {
      if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      if (dropOn !== key) setDropOn(key);
    },
    onDragLeave: () => setDropOn((current) => current === key ? undefined : current),
    onDrop: (event: ReactDragEvent) => {
      const ids: string[] = JSON.parse(event.dataTransfer.getData(DRAG_TYPE) || "[]");
      event.preventDefault();
      event.stopPropagation();
      setDropOn(undefined);
      // A project stays at the top level, and dropping something where it already is does nothing.
      const moved = files.filter((file) => ids.includes(file.id) && file.id !== destination && file.kind !== "project" && file.parentId !== destination);
      if (!moved.length) return;
      setSelection([]);
      const origins = new Map(moved.map((file) => [file.id, file.parentId]));
      void perform(async () => { for (const file of moved) await updateFile(file.id, { parentId: destination }); },
        moved.length === 1 ? t("File moved") : t("{0} items moved").replace("{0}", String(moved.length)),
        async () => { for (const file of moved) await updateFile(file.id, { parentId: origins.get(file.id) ?? null }); });
    },
  });

  /* ---- menus ---- */
  function fileEntries(targets: WorkspaceFile[]): Entry[] {
    const [file] = targets;
    const one = targets.length === 1;
    if (trash) return [
      { id: "restore", label: t("Restore"), icon: <RotateCcw size={20}/>, run: () => restore(targets) },
      { id: "purge", label: t("Delete forever"), icon: <Trash2 size={20}/>, run: () => setAction({ type: "purge", files: targets }) },
    ];
    const editors = one && file.kind === "upload" ? editorsFor(file) : [];
    const movable = targets.filter((target) => target.kind !== "project");
    return [
      ...(one ? [isContainer(file.kind)
        ? { id: "open", label: t("Open"), icon: <Folder size={20}/>, run: () => open(file) }
        : { id: "open", label: t("Open with"), icon: <ExternalLink size={20}/>, children: [
          { id: "open.default", label: file.kind === "upload" ? t("Preview") : t(kinds[file.kind].product),
            icon: isOffice(file.kind) ? <ProductIcon kind={file.kind} size={20}/> : <Eye size={20}/>, run: () => open(file) },
          ...editors.map((kind) => ({ id: `open.${kind}`, label: t(kinds[kind].product), icon: <ProductIcon kind={kind} size={20}/>,
            run: () => openWith(file, kind) })),
          "separator" as const,
          { id: "open.tab", label: t("Open in new tab"), icon: <ExternalLink size={20}/>, run: () => { window.open(filePath(file), "_blank", "noopener"); } },
        ] satisfies Entry[] }, "separator" as const] : []),
      ...(one && !isContainer(file.kind) ? [{ id: "download", label: t("Download"), icon: <Download size={20}/>, run: () => save(file) }] : []),
      ...(one ? [{ id: "rename", label: t("Rename"), icon: <Pencil size={20}/>, run: () => setAction({ type: "name", file }) }] : []),
      ...(one && !isContainer(file.kind) ? [{ id: "copy", label: t("Make a copy"), icon: <Copy size={20}/>,
        run: () => perform(() => duplicateFile(file.id, t("Copy of {0}").replace("{0}", file.name)), t("File copied")) }] : []),
      "separator",
      { id: "organize", label: t("Organize"), icon: <FolderInput size={20}/>, children: [
        { id: "move", label: t("Move"), icon: <FolderInput size={20}/>, disabled: !movable.length,
          title: movable.length ? undefined : t("A project stays at the top level."), run: () => startMove(movable) },
        { id: "star", label: t(targets.every((target) => target.starred) ? "Remove from starred" : "Add to starred"), icon: <Star size={20}/>,
          run: () => star(targets) },
      ] },
      ...(one ? [{ id: "details", label: t(isContainer(file.kind) ? "Folder information" : "File information"), icon: <Info size={20}/>,
        run: () => setDetails(file) },
      { id: "offline", label: t("Make available offline"), icon: <CircleCheck size={20}/>, disabled: true,
        title: t("Files in this workspace are stored on this device and open without a connection.") }] : []),
      "separator",
      { id: "trash", label: t("Move to trash"), icon: <Trash2 size={20}/>, shortcut: "Delete", run: () => moveToTrash(targets) },
    ];
  }
  const newEntries = (): Entry[] => [
    { id: "folder", label: t("New folder"), icon: <FolderPlus size={20}/>, run: () => setAction({ type: "folder" }) },
    "separator",
    { id: "upload", label: t("File upload"), icon: <FileUp size={20}/>, run: () => fileInput.current?.click() },
    { id: "upload-folder", label: t("Folder upload"), icon: <FolderUp size={20}/>, run: () => folderInput.current?.click() },
    "separator",
    { id: "project", label: t("New project"), icon: <FolderKanban size={20}/>, run: () => setAction({ type: "project" }) },
    "separator",
    ...officeKinds.map((kind): Item => ({ id: kind, label: t(kinds[kind].product), icon: <ProductIcon kind={kind} size={20}/>, run: () => create(kind) })),
  ];
  const below = (event: ReactMouseEvent, entries: Entry[], label: string, wide = false) => {
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ x: box.left, y: box.bottom + 2, entries, label, wide });
  };

  /* ---- selection ---- */
  // On a touch screen a tap opens, as it does in the reference product's mobile layout.
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  function pick(event: ReactMouseEvent, file: WorkspaceFile) {
    if ((event.target as HTMLElement).closest("button")) return;
    if (coarse && !trash) return open(file);
    if (event.metaKey || event.ctrlKey) {
      setSelection(selection.includes(file.id) ? selection.filter((entry) => entry !== file.id) : [...selection, file.id]);
    } else if (event.shiftKey && anchor.current) {
      const ids = order.map((entry) => entry.id);
      const [from, to] = [ids.indexOf(anchor.current), ids.indexOf(file.id)].sort((left, right) => left - right);
      setSelection(ids.slice(Math.max(0, from), to + 1));
      return;
    } else setSelection([file.id]);
    anchor.current = file.id;
  }
  function contextMenu(event: ReactMouseEvent, file: WorkspaceFile) {
    event.preventDefault();
    const targets = selection.includes(file.id) ? picked : [file];
    if (!selection.includes(file.id)) { setSelection([file.id]); anchor.current = file.id; }
    setMenu({ x: event.clientX, y: event.clientY, entries: fileEntries(targets), label: t("Actions"), wide: true });
  }
  function itemKeys(event: ReactKeyboardEvent, file: WorkspaceFile) {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" && !trash) open(file);
    else if (event.key === " ") { event.preventDefault(); setSelection(selection.includes(file.id) ? selection.filter((entry) => entry !== file.id) : [...selection, file.id]); }
    else if (event.key.startsWith("Arrow")) {
      const items = Array.from(document.querySelectorAll<HTMLElement>(".dr-item"));
      const next = items[items.indexOf(event.currentTarget as HTMLElement) + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1)];
      if (next) { event.preventDefault(); next.focus(); }
    }
  }
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      const typing = (event.target as HTMLElement).closest?.("input, textarea, select, dialog, [contenteditable]");
      if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        search.current?.focus();
      } else if (typing || menu) return;
      else if (event.key === "Escape") setSelection([]);
      else if ((event.key === "Delete" || event.key === "Backspace") && picked.length && !trash) void moveToTrash(picked);
      else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a" && order.length) { event.preventDefault(); setSelection(order.map((file) => file.id)); }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });

  /* ---- pieces ---- */
  const more = (file: WorkspaceFile) => <button type="button" className="dr-more" aria-label={t("Actions for {0}").replace("{0}", file.name)}
    title={t("More actions")} aria-haspopup="menu" onClick={(event) => {
      if (!selection.includes(file.id)) setSelection([file.id]);
      below(event, fileEntries(selection.includes(file.id) ? picked : [file]), t("Actions"), true);
    }}><EllipsisVertical size={18}/></button>;
  const itemProps = (file: WorkspaceFile) => ({
    "aria-selected": selection.includes(file.id), "aria-label": file.name, tabIndex: 0, "data-kind": file.kind,
    onClick: (event: ReactMouseEvent) => pick(event, file),
    onDoubleClick: (event: ReactMouseEvent) => { if (!(event.target as HTMLElement).closest("button") && !trash) open(file); },
    onContextMenu: (event: ReactMouseEvent) => contextMenu(event, file),
    onKeyDown: (event: ReactKeyboardEvent) => itemKeys(event, file),
    // Dragging an item carries the whole selection when the item is part of it.
    draggable: !trash,
    onDragStart: (event: ReactDragEvent) => {
      const dragged = selection.includes(file.id) ? picked : [file];
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(dragged.map((entry) => entry.id)));
      event.dataTransfer.effectAllowed = "move";
    },
    ...(isContainer(file.kind) && !trash ? dropTarget(file.id, file.id) : {}),
    "data-drop": dropOn === file.id || undefined,
  });
  const reason = (file: WorkspaceFile) => `${t((file.openedAt ?? 0) >= file.modifiedAt ? "You opened" : "You modified")} • ${formatWhen(activity(file), locale)}`;
  const location = (file: WorkspaceFile) => ancestry(files, file).at(-1)?.name ?? t("My files");

  const tile = (file: WorkspaceFile) => <div key={file.id} role="gridcell" className="dr-item dr-tile" {...itemProps(file)}>
    <FileMark file={file} size={24}/><strong title={file.name}>{file.name}</strong>
    {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("Starred")}/>}{more(file)}
  </div>;
  const card = (file: WorkspaceFile) => <div key={file.id} role="gridcell" className={`dr-item dr-card ${home ? "with-reason" : ""}`} {...itemProps(file)}>
    <div className="dr-card-head"><FileMark file={file}/><strong title={file.name}>{file.name}</strong>
      {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("Starred")}/>}{more(file)}</div>
    {/* The product class gives the glyph of a Base, Board or PDF miniature its product color. */}
    <div className={`dr-card-thumb product-${file.kind}`}>
      {isOffice(file.kind) ? <Cover file={file}><Thumbnail kind={file.kind} templateId={file.templateId} preview={file.preview}/></Cover>
        : file.preview?.startsWith("data:image/") ? <img src={file.preview} alt="" loading="lazy" draggable={false}/>
          : <span className="dr-card-glyph"><FileMark file={file} size={64}/></span>}
    </div>
    {home && <div className="dr-card-foot"><span className="dr-avatar" aria-hidden/><span>{reason(file)}</span></div>}
  </div>;
  const columns = home ? ["Name", "Reason suggested", "Owner", "Location"]
    : page === "storage" && !searching ? ["Name", "Storage used"]
      : trash ? ["Name", "Owner", "Date trashed", "File size"] : ["Name", "Owner", page === "recent" ? "Date opened" : "Date modified", "File size"];
  const row = (file: WorkspaceFile) => <tr key={file.id} role="row" className="dr-item dr-row" {...itemProps(file)}>
    <td><span className="dr-row-name"><FileMark file={file}/><strong>{file.name}</strong>
      {file.starred && <StarFilled size={14} className="dr-starred" aria-label={t("Starred")}/>}</span></td>
    {home ? <><td>{reason(file)}</td><td>{t("me")}</td><td>{location(file)}</td></>
      : page === "storage" && !searching ? <td>{formatSize(file.size ?? 0)}</td>
        : <><td>{t("me")}</td>
          <td>{formatWhen((trash ? file.trashedAt : page === "recent" ? file.openedAt : undefined) ?? file.modifiedAt, locale)}</td>
          <td>{file.kind === "upload" ? formatSize(file.size ?? 0) : "—"}</td></>}
    <td className="dr-row-actions">
      {!trash && <><button type="button" className="dr-quick" aria-label={t("Rename")} title={t("Rename")} onClick={() => setAction({ type: "name", file })}><Pencil size={18}/></button>
        <button type="button" className="dr-quick" aria-label={t(file.starred ? "Remove from starred" : "Add to starred")}
          title={t(file.starred ? "Remove from starred" : "Add to starred")} onClick={() => void star([file])}>{file.starred ? <StarFilled size={18}/> : <Star size={18}/>}</button></>}
      {more(file)}</td>
  </tr>;
  const sortLabel = t(sortKeys[sort.key]);
  // Names read A to Z and dates newest first until the direction is reversed.
  const ascending = sort.key === "name" ? !sort.reverse : sort.reverse;
  const Direction = ascending ? ArrowUp : ArrowDown;
  const sortMenu = (event: ReactMouseEvent) => below(event, (Object.keys(sortKeys) as SortKey[]).map((key) => (
    { id: key, label: t(sortKeys[key]), checked: sort.key === key, run: () => setSort({ key, reverse: false }) })), t("Sort"));
  const list = (entries: WorkspaceFile[], head = true) => <table className="dr-list" role="grid" aria-multiselectable>
    {head && <thead><tr>{columns.map((column, index) => <th key={column} scope="col">
      {sortable && index === 0 ? <span className="dr-sort"><button type="button" onClick={sortMenu} aria-haspopup="menu">{sortLabel}</button>
        <button type="button" className="dr-sort-direction" aria-label={t("Reverse sort direction")} title={t("Reverse sort direction")}
          onClick={() => setSort({ ...sort, reverse: !sort.reverse })}><Direction size={18}/></button></span> : t(column)}
    </th>)}<th scope="col"><span className="sr-only">{t("Actions")}</span></th></tr></thead>}
    <tbody>{entries.map(row)}</tbody>
  </table>;
  const grid = (entries: WorkspaceFile[]) => {
    const folders = entries.filter((file) => isContainer(file.kind));
    const rest = entries.filter((file) => !isContainer(file.kind));
    return <div role="grid" aria-multiselectable className="dr-grid-wrap">
      {folders.length > 0 && <div role="row" className="dr-grid dr-tiles">{folders.map(tile)}</div>}
      {rest.length > 0 && <div role="row" className="dr-grid">{rest.map(card)}</div>}
    </div>;
  };
  // Storage is a table of sizes in either layout, as it is in the reference product.
  const body = (entries: WorkspaceFile[], head = true) => view === "list" || page === "storage" && !searching ? list(entries, head) : grid(entries);
  const viewToggle = <div className="dr-view" role="radiogroup" aria-label={t("File layout")}>
    {(["list", "grid"] as const).map((mode) => <button key={mode} type="button" role="radio" aria-checked={view === mode}
      aria-label={t(mode === "list" ? "List layout" : "Grid layout")} title={t(mode === "list" ? "List layout" : "Grid layout")}
      onClick={() => writePreference("view", mode)}>{view === mode && <Check size={18}/>}{mode === "list" ? <List size={18}/> : <LayoutGrid size={16}/>}</button>)}
  </div>;
  const chip = (label: string, active: string | undefined, entries: Entry[], clear: () => void) =>
    <span className={`dr-chip ${active ? "active" : ""}`}>
      <button type="button" aria-haspopup="menu" onClick={(event) => below(event, entries, label)}>{active ?? label}{!active && <Caret/>}</button>
      {active && <button type="button" className="dr-chip-clear" aria-label={format(t, "Clear {0} filter", label, true)} onClick={clear}><X size={16}/></button>}
    </span>;
  const typeEntries = typeFilters.map((entry): Item => ({ id: entry, label: t(typeNames[entry]), checked: type === entry,
    icon: entry === "folder" ? <Folder size={20} fill="currentColor"/> : entry === "image" ? <FileImage size={20} className="dr-mark tone-media"/>
      : entry === "video" ? <FileVideo size={20} className="dr-mark tone-media"/> : entry === "audio" ? <FileAudio size={20} className="dr-mark tone-media"/>
        : <ProductIcon kind={entry} size={20}/>,
    run: () => setType(entry) }));
  const dateEntries = dateFilters.map((entry): Item => ({ id: entry, label: dateName(entry, t), checked: modified === entry, run: () => setModified(entry) }));

  const pageName = drivePages[page as keyof typeof drivePages];
  const title = searching ? t("Search results") : home ? t("Welcome to Drive") : here ? here.name : t(pageName ?? "My files");
  const missing = inside && !here;
  const usage = estimate && t("{0} of {1} used").replace("{0}", formatSize(estimate.usage)).replace("{1}", formatSize(estimate.quota));
  const emptyText = searching || type || modified ? t("No matching files") : trash ? t("Trash is empty") : page === "projects" ? t("No projects yet")
    : page === "recent" ? t("No recent files") : page === "starred" ? t("No starred files") : page === "storage" ? t("No uploaded files")
      : t("No files here yet");
  const emptyHint = searching || type || modified ? "" : trash ? t("Items moved to the trash appear here until you delete them forever.")
    : page === "projects" ? t("A project keeps the files of one piece of work together, apart from My files.")
      : page === "recent" || page === "storage" ? "" : page === "starred" ? t("Add a star to the files and folders you want to find quickly.")
        : t("Drop files here or use the New button.");

  return <div className={`dr ${navOpen ? "nav-open" : ""}`}>
    <header className="dr-bar">
      <button type="button" className="dr-icon dr-nav-toggle" aria-label={t("Main menu")} aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><MenuIcon size={24}/></button>
      <a className="dr-logo" href="#/" title={t("Drive")}><ProductIcon kind="drive" size={40}/><span>{t("Drive")}</span></a>
      <form className="dr-search" role="search" onSubmit={(event) => event.preventDefault()}>
        <button type="submit" aria-label={t("Search")} title={t("Search")}><Search size={24}/></button>
        <input ref={search} type="search" placeholder={t("Search in Drive")} aria-label={t("Search in Drive")} value={query}
          onChange={(event) => { setQuery(event.target.value); setSelection([]); }}/>
        {query && <button type="button" aria-label={t("Clear search")} title={t("Clear search")}
          onClick={() => { setQuery(""); search.current?.focus(); }}><X size={24}/></button>}
      </form>
      <div className="dr-bar-end">
        <button type="button" className="dr-icon" aria-label={t("Help")} title={t("Help")} onClick={() => setDialog("help")}><CircleHelp size={24}/></button>
        <button type="button" className="dr-icon" aria-label={t("Settings")} title={t("Settings")} onClick={() => setDialog("settings")}><Settings size={24}/></button>
        <details className="dr-apps">
          <summary className="dr-icon" aria-label={t("Apps")} title={t("Apps")}><Grip size={24}/></summary>
          <div className="dr-apps-panel">
            {officeKinds.map((kind) => <a key={kind} href={`#/${kind}`}><ProductIcon kind={kind} size={40}/><span>{t(kinds[kind].product)}</span></a>)}
          </div>
        </details>
      </div>
    </header>

    <aside className="dr-side">
      <button type="button" className="dr-new" aria-haspopup="menu" aria-label={t("New")} onClick={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        setMenu({ x: box.left, y: box.top - 1, entries: newEntries(), label: t("New"), wide: true });
      }}><NewMark size={24}/><span>{t("New")}</span></button>
      <nav aria-label={t("Drive")}>
        {navigation.map((group, index) => <div key={index} className="dr-nav-group">
          {group.map(({ page: target, icon: Icon }) => {
            const current = !searching && (page === target && !inside || target === "files" && inside && !project);
            const tree = target === "projects" && projects.length > 0;
            return <Fragment key={target}>
              <div className="dr-nav-item">
                {/* The expander sits over the left edge of the link, as the tree arrows of the reference product do. */}
                {tree && <button type="button" className="dr-expander" aria-label={t(collapsed ? "Expand" : "Collapse")}
                  aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><ChevronRight size={14}/></button>}
                <a href={`#/${target}`} aria-current={current ? "page" : undefined}
                  {...(target === "files" ? dropTarget("files", null) : {})} data-drop={target === "files" && dropOn === "files" || undefined}>
                  <i/><Icon size={20}/><span>{t(drivePages[target])}</span></a>
              </div>
              {target === "projects" && !collapsed && projects.map((entry) => <a key={entry.id} className="dr-nav-sub" href={filePath(entry)}
                aria-current={project?.id === entry.id ? "page" : undefined} title={entry.name}
                {...dropTarget(`nav:${entry.id}`, entry.id)} data-drop={dropOn === `nav:${entry.id}` || undefined}>
                <i/><FolderKanban size={20}/><span>{entry.name}</span></a>)}
            </Fragment>;
          })}
        </div>)}
      </nav>
      {estimate && <a className="dr-storage" href="#/storage">
        <span className="dr-meter"><i style={{ width: `${Math.min(100, Math.max(estimate.quota ? estimate.usage / estimate.quota * 100 : 0, 1))}%` }}/></span>
        <span>{usage}</span>
      </a>}
    </aside>
    {navOpen && <div className="dr-scrim" onClick={() => setNavOpen(false)}/>}

    <main className={`dr-panel ${dropping ? "dropping" : ""}`}
      onDragOver={(event) => { if (!trash && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDropping(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropping(false); }}
      onDrop={(event) => { if (trash) return; event.preventDefault(); setDropping(false); receive(event.dataTransfer.files); }}
      onClick={(event) => { if (!(event.target as HTMLElement).closest(".dr-item, button, a, input, .dr-menu-layer")) setSelection([]); }}>
      <div className="dr-head">
        {here && !searching ? <nav className="dr-crumbs" aria-label={t("Folder")}>
          <a href={project ? "#/projects" : "#/files"} {...(project ? {} : dropTarget("crumb:root", null))}
            data-drop={dropOn === "crumb:root" || undefined}>{t(project ? "Projects" : "My files")}</a>
          {parents.map((parent) => <Fragment key={parent.id}><ChevronRight size={24}/>
            <a href={filePath(parent)} {...dropTarget(`crumb:${parent.id}`, parent.id)} data-drop={dropOn === `crumb:${parent.id}` || undefined}>{parent.name}</a></Fragment>)}
          <ChevronRight size={24}/><h1>{here.name}</h1>
        </nav> : <h1>{title}</h1>}
        {!home && !missing && page !== "storage" && viewToggle}
      </div>

      {error && <p className="dr-error" role="alert">{error}<button type="button" aria-label={t("Dismiss error")} onClick={() => setError("")}><X size={18}/></button></p>}

      {!missing && (picked.length > 0 ? <div className="dr-selection" role="toolbar" aria-label={t("Actions")}>
        <button type="button" aria-label={t("Clear selection")} title={t("Clear selection")} onClick={() => setSelection([])}><X size={20}/></button>
        <span>{t("{0} selected").replace("{0}", String(picked.length))}</span>
        {trash ? <>
          <button type="button" aria-label={t("Restore")} title={t("Restore")} onClick={() => void restore(picked)}><RotateCcw size={20}/></button>
          <button type="button" aria-label={t("Delete forever")} title={t("Delete forever")} onClick={() => setAction({ type: "purge", files: picked })}><Trash2 size={20}/></button>
        </> : <>
          {picked.length === 1 && !isContainer(picked[0].kind) && <button type="button" aria-label={t("Download")} title={t("Download")} onClick={() => void save(picked[0])}><Download size={20}/></button>}
          {picked.some((file) => file.kind !== "project") && <button type="button" aria-label={t("Move")} title={t("Move")}
            onClick={() => startMove(picked.filter((file) => file.kind !== "project"))}><FolderInput size={20}/></button>}
          <button type="button" aria-label={t("Move to trash")} title={t("Move to trash")} onClick={() => void moveToTrash(picked)}><Trash2 size={20}/></button>
          <button type="button" aria-label={t("More actions")} title={t("More actions")} aria-haspopup="menu"
            onClick={(event) => below(event, fileEntries(picked), t("Actions"), true)}><EllipsisVertical size={20}/></button>
        </>}
      </div> : home ? <div className="dr-section">
        <button type="button" className="dr-section-toggle" aria-expanded={suggestions} onClick={() => setSuggestions(!suggestions)}>
          <ChevronDown size={22}/>{t("Suggested files")}</button>
        {viewToggle}
      </div> : page === "projects" && !searching ? <div className="dr-chips">
        <button type="button" className="dr-outlined" onClick={() => setAction({ type: "project" })}><FolderKanban size={18}/>{t("Create a project")}</button>
      </div> : page === "storage" && !searching ? null : <div className="dr-chips">
        {chip(t("Type"), type && t(typeNames[type]), typeEntries, () => setType(undefined))}
        {chip(t("Modified"), modified && dateName(modified, t), dateEntries, () => setModified(undefined))}
      </div>)}

      <div className="dr-content">
        {page === "storage" && !searching && estimate && <div className="dr-usage">
          <p><strong>{formatSize(estimate.usage)}</strong> {t("of {0} used").replace("{0}", formatSize(estimate.quota))}</p>
          <span className="dr-meter"><i style={{ width: `${Math.min(100, Math.max(estimate.quota ? estimate.usage / estimate.quota * 100 : 0, .5))}%` }}/></span>
          <small>{t("Files are stored in this browser. The limit is what the browser allows this site.")}</small>
        </div>}
        {trash && !missing && files.some((file) => file.trashedAt) && <div className="dr-banner">
          <span>{t("Items stay in the trash until you delete them forever.")}</span>
          <button type="button" onClick={() => setAction({ type: "purge", files: files.filter((file) => file.trashedAt && !ancestry(files, file).some((parent) => parent.trashedAt)) })}>{t("Empty trash")}</button>
        </div>}
        {missing ? <div className="dr-empty"><Folder size={48} strokeWidth={1.2}/><strong>{t(page === "project" ? "Project unavailable." : "Folder unavailable.")}</strong>
          <a href={page === "project" ? "#/projects" : "#/files"}>{t(page === "project" ? "Back to projects" : "Back to files")}</a></div>
          : order.length === 0 ? <div className="dr-empty">
            {trash ? <Trash2 size={48} strokeWidth={1.2}/> : page === "projects" ? <FolderKanban size={48} strokeWidth={1.2}/> : <Folder size={48} strokeWidth={1.2}/>}
            <strong>{emptyText}</strong>{emptyHint && <p>{emptyHint}</p>}
            {page === "projects" && !searching && <button type="button" className="dr-filled" onClick={() => setAction({ type: "project" })}><FolderKanban size={18}/>{t("Create a project")}</button>}
            {(searching || type || modified) && <button type="button" className="dr-text" onClick={() => { setQuery(""); setType(undefined); setModified(undefined); }}>{t("Clear search")}</button>}
          </div>
            : home ? (suggestions ? <>{body(order)}{displayed.length > order.length && <button type="button" className="dr-text" onClick={() => setShowAll(true)}>{t("View more")}</button>}</> : null)
              : page === "recent" && !searching ? groupByDay(order, (file) => file.openedAt ?? 0).map((section, index) => <section key={section.label} aria-label={t(section.label)}>
                <h2 className="dr-group">{t(section.label)}</h2>{body(section.files, index === 0)}</section>)
                : <>
                  {view === "grid" && sortable && <div className="dr-sort dr-sort-grid"><button type="button" onClick={sortMenu} aria-haspopup="menu">{sortLabel}</button>
                    <button type="button" className="dr-sort-direction" aria-label={t("Reverse sort direction")} title={t("Reverse sort direction")}
                      onClick={() => setSort({ ...sort, reverse: !sort.reverse })}><Direction size={18}/></button></div>}
                  {body(order)}
                </>}
      </div>
      {dropping && <div className="dr-drop" aria-hidden><FileUp size={28}/>{t("Drop files to upload them here")}</div>}
    </main>

    <input ref={fileInput} type="file" multiple hidden aria-label={t("File upload")} onChange={(event) => { receive(event.currentTarget.files); event.currentTarget.value = ""; }}/>
    <input ref={folderInput} type="file" multiple hidden aria-label={t("Folder upload")} {...{ webkitdirectory: "" }}
      onChange={(event) => { receive(event.currentTarget.files, true); event.currentTarget.value = ""; }}/>
    {menu && <FloatingMenu menu={menu} onClose={() => setMenu(undefined)}/>}
    {notice && <div className="dr-toast" role="status"><span>{notice.text}</span>
      {notice.undo && <button type="button" onClick={() => { const undo = notice.undo!; setNotice(undefined); void perform(undo); }}>{t("Undo")}</button>}
      <button type="button" aria-label={t("Close")} onClick={() => setNotice(undefined)}><X size={18}/></button></div>}
    {action && <FileDialog action={action} files={files} onSubmit={submit} onClose={() => setAction(undefined)}/>}
    {details && <DetailsDialog file={details} files={files} onClose={() => setDetails(undefined)}/>}
    {dialog === "settings" && <SettingsDialog onClose={() => setDialog(undefined)}/>}
    {dialog === "help" && <HelpDialog onClose={() => setDialog(undefined)}/>}
  </div>;
}

/** What the workspace knows about one file, as the reference product lists it under "File information". */
export function DetailsDialog({ file, files, onClose }: { file: WorkspaceFile; files: WorkspaceFile[]; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const when = (time?: number) => time ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time) : "—";
  const path = ancestry(files, file);
  const root = path[0]?.kind === "project" ? [] : [t("My files")];
  const rows: [string, string][] = [
    ["Type", typeLabel(file, t)],
    ...(file.kind === "upload" ? [["Size", formatSize(file.size ?? 0)] as [string, string]] : []),
    ["Location", [...root, ...path.map((parent) => parent.name)].join(" / ")],
    ["Owner", t("me")],
    ["Modified", when(file.modifiedAt)], ["Opened", when(file.openedAt)], ["Created", when(file.createdAt)],
  ];
  return <dialog ref={dialog} className="app-dialog dr-details" onCancel={onClose} onClose={onClose} aria-labelledby="dr-details-title">
    <h2 id="dr-details-title">{file.name}</h2>
    <dl>{rows.map(([label, value]) => <Fragment key={label}><dt>{t(label)}</dt><dd>{value}</dd></Fragment>)}</dl>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("Close")}</button></div>
  </dialog>;
}

