import { FileText, FileType, Presentation, ScrollText, Shapes, Sheet, TableProperties } from "lucide-react";
import { ArrowLeft, ChevronRight, File, FolderClosed, FolderKanban, Grip, HardDrive } from "./ui/icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "./i18n";
import { ancestry, isContainer, isTrashed, kinds, officeKinds, type Kind, type OfficeKind, type WorkspaceFile } from "./model";

/** Pieces shared by the file manager, the product home pages and the editor shell. */

export const kindIcons = {
  doc: FileText, smartdoc: ScrollText, sheet: Sheet, slide: Presentation, base: TableProperties, board: Shapes, pdf: FileType,
  folder: FolderClosed, project: FolderKanban, upload: File,
};

/** Chinese text sets a space between its characters and a Latin word or number next to them: "新建 PDF". */
const spaced = (text: string) => text.replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2").replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2");

/** "New document" in English and "新建文档" in Chinese, which joins without a space and has no letter case. */
export function phrase(t: (text: string) => string, verb: string, noun: string) {
  if (t(verb) !== verb) return spaced(`${t(verb)}${t(noun)}`);
  return `${verb} ${/^[A-Z]{2}/.test(noun) ? noun : noun.toLowerCase()}`;
}

/**
 * A sentence with one noun in it, such as `format(t, "Start a new {0}", "Document")`. A translation places
 * the noun where its language wants it; English lowercases it unless it is an acronym such as PDF.
 */
export function format(t: (text: string) => string, template: string, noun: string, keepCase = false) {
  const translated = t(template);
  if (translated !== template) return spaced(translated.replace("{0}", t(noun)));
  return translated.replace("{0}", keepCase || /^[A-Z]{2}/.test(noun) ? noun : noun.toLowerCase());
}

export const filePath = (file: WorkspaceFile) =>
  `#/${file.kind === "folder" ? "folder" : file.kind === "project" ? "project" : "file"}/${file.id}`;
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The "new" plus of this workspace: four capsules around an open center, in the colors of the Univer mark. */
export function NewMark({ size }: { size: number }) {
  return <svg className="new-mark" width={size} height={size} viewBox="0 0 72 72" aria-hidden>
    <rect x="31" y="11" width="10" height="22" rx="5" fill="#0492ED"/>
    <rect x="39" y="31" width="22" height="10" rx="5" fill="#00B197"/>
    <rect x="31" y="39" width="10" height="22" rx="5" fill="#0B00D0"/>
    <rect x="11" y="31" width="22" height="10" rx="5" fill="#029DCE"/>
  </svg>;
}

/** Drive's own mark: a folder in a blue-to-violet blend with a cloud on its front. Drawn for this application. */
function DriveMark({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
    <defs>
      <linearGradient id="ow-drive-front" x1="6" y1="16" x2="42" y2="42" gradientUnits="userSpaceOnUse">
        <stop stopColor="#4ea1ff"/><stop offset="1" stopColor="#7a5cff"/>
      </linearGradient>
    </defs>
    <path d="M6 13a5 5 0 0 1 5-5h8.4a5 5 0 0 1 3.7 1.6l1.9 2.1a3.5 3.5 0 0 0 2.6 1.1H37a5 5 0 0 1 5 5V24H6z" fill="#2b5fe3"/>
    <rect x="4" y="16.5" width="40" height="24.5" rx="6.5" fill="url(#ow-drive-front)"/>
    <path d="M18.6 34.5a4.6 4.6 0 0 1-.5-9.17 6.6 6.6 0 0 1 12.6-1.1 5.2 5.2 0 0 1-.9 10.27z" fill="#fff" fillOpacity=".96"/>
  </svg>;
}

/** A product's mark: a soft tile in a tint of the product color with the glyph in a deeper shade of it. */
export function ProductIcon({ kind, size = 24 }: { kind: OfficeKind | "drive"; size?: number }) {
  if (kind === "drive") return <span className="product-icon product-drive" style={{ width: size, height: size }} aria-hidden><DriveMark size={size}/></span>;
  const Icon = kindIcons[kind];
  // In a list or a menu the mark is too small for a tile: there the glyph stands alone, in the product color.
  const bare = size < 22;
  return <span className={`product-icon product-${kind} ${bare ? "bare" : ""}`} style={{ width: size, height: size }} aria-hidden>
    <span style={{ borderRadius: Math.max(3, Math.round(size * .28)) }}>
      <Icon size={bare ? size : Math.round(size * .58)} strokeWidth={2}/>
    </span>
  </span>;
}

export function Popover({ icon, label, children, className, title }: {
  icon: ReactNode; label: string; children: ReactNode; className?: string; title?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [up, setUp] = useState(false);
  const [shift, setShift] = useState(0);
  useEffect(() => {
    function close(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node) && ref.current) ref.current.open = false;
    }
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, []);
  return <details className={`popover ${up ? "up" : ""} ${className ?? ""}`} ref={ref} onToggle={() => {
    // The menu opens upward when the space below the button cannot hold it, and slides sideways to stay on screen.
    const items = ref.current?.querySelector<HTMLElement>(".popover-items");
    if (!ref.current?.open || !items) return;
    const button = ref.current.getBoundingClientRect();
    const menu = items.getBoundingClientRect();
    const left = menu.left - shift;
    setUp(button.bottom + menu.height + 12 > window.innerHeight && button.top - menu.height > 12);
    setShift(Math.round(Math.max(0, 8 - left) - Math.max(0, left + menu.width - (document.documentElement.clientWidth - 8))));
  }} onKeyDown={(event) => {
    if (event.key === "Escape" && ref.current?.open) {
      event.stopPropagation();
      ref.current.open = false;
      ref.current.querySelector("summary")?.focus();
    }
  }}>
    <summary aria-label={label} title={title ?? label}>{icon}</summary>
    <div className="popover-items" style={shift ? { translate: `${shift}px 0` } : undefined} onClick={(event) => {
      if ((event.target as HTMLElement).closest("button, a") && ref.current) ref.current.open = false;
    }}>{children}</div>
  </details>;
}

/**
 * The apps behind the nine-dot button, laid out as in Google's launcher: a tinted panel around a lighter card of
 * tiles, three to a row. It closes when an app is chosen, on Escape, and on a click anywhere else.
 */
export function AppsLauncher({ current }: { current: OfficeKind | "drive" }) {
  const t = useT();
  return <Popover className="apps" label={t("Apps")} icon={<Grip size={24}/>}>
    <div className="apps-card">
      {(["drive", ...officeKinds] as const).map((app) => <a key={app} href={app === "drive" ? "#/" : `#/${app}`}
        aria-current={app === current ? "page" : undefined}>
        <ProductIcon kind={app} size={40}/><span>{app === "drive" ? t("Drive") : t(kinds[app].product)}</span>
      </a>)}
    </div>
  </Popover>;
}

export type Action = { type: "name"; file: WorkspaceFile } | { type: "move"; files: WorkspaceFile[] } | { type: "purge"; files: WorkspaceFile[] }
  | { type: "folder" } | { type: "project" };

/**
 * The dialogs of the file lists, in the arrangement of the reference product: a title, one field or a short
 * explanation, and text buttons on the right. Moving browses the folders instead of listing every path.
 */
export function FileDialog({ action, files, onClose, onSubmit }: {
  action: Action; files: WorkspaceFile[]; onClose: () => void; onSubmit: (value: string) => Promise<void>;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const naming = action.type === "name" || action.type === "folder" || action.type === "project";
  const [value, setValue] = useState(action.type === "name" ? action.file.name
    : action.type === "folder" ? t("Untitled folder") : action.type === "project" ? t("Untitled project") : "");
  // Where the move dialog is looking: `undefined` lists My files and the projects, `null` is the top of My files.
  const [place, setPlace] = useState<string | null | undefined>(action.type === "move" ? action.files[0].parentId : undefined);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { dialog.current?.showModal(); field.current?.select(); }, []);
  const live = files.filter((file) => isContainer(file.kind) && !isTrashed(files, file));
  const moved = action.type === "move" ? action.files : [];
  // A folder cannot go into itself or into anything it holds.
  const allowed = (folder: WorkspaceFile) => !moved.some((file) => file.id === folder.id || ancestry(files, folder).some((parent) => parent.id === file.id));
  const current = live.find((file) => file.id === place);
  const inProject = current ? [...ancestry(files, current), current][0].kind === "project" : false;
  const choices = place === undefined ? live.filter((file) => file.kind === "project")
    : live.filter((file) => file.kind === "folder" && file.parentId === place && allowed(file));
  const title = action.type === "name" ? t("Rename") : action.type === "folder" ? t("New folder") : action.type === "project" ? t("New project")
    : action.type === "purge" ? t("Delete forever?")
      : moved.length === 1 ? t("Move “{0}”").replace("{0}", moved[0].name) : t("Move {0} items").replace("{0}", String(moved.length));
  const unchanged = action.type === "move" && (place === undefined || moved.every((file) => file.parentId === place));
  return <dialog ref={dialog} className="app-dialog file-dialog" onCancel={onClose} aria-labelledby="dialog-title">
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit(action.type === "move" ? place ?? "" : value.trim()); onClose(); } catch (error) { setError(errorText(error)); setBusy(false); }
    }}>
      <h2 id="dialog-title">{title}</h2>
      {action.type === "purge" ? <p>{action.files.length === 1 ? (() => {
        const [before, after] = t(isContainer(action.files[0].kind) ? "{0} and everything in it will be deleted forever and you won't be able to restore it."
          : "{0} will be deleted forever and you won't be able to restore it.").split("{0}");
        return <>{before}<strong>{action.files[0].name}</strong>{after}</>;
      })() : t("{0} items will be deleted forever and you won't be able to restore them.").replace("{0}", String(action.files.length))}</p>
        : action.type === "move" ? <div className="move-browser">
          <div className="move-place">
            {place !== undefined && <button type="button" aria-label={t("Back")} title={t("Back")}
              onClick={() => setPlace(current && current.kind !== "project" ? current.parentId : undefined)}><ArrowLeft size={20}/></button>}
            <strong>{place === undefined ? t("All locations") : current ? current.name : t("My files")}</strong>
          </div>
          <div className="move-list" role="listbox" aria-label={t("Destination")}>
            {place === undefined && <button type="button" role="option" aria-selected={false} onClick={() => setPlace(null)}>
              <HardDrive size={20}/><span>{t("My files")}</span><ChevronRight size={20}/></button>}
            {choices.map((folder) => <button type="button" role="option" aria-selected={false} key={folder.id} onClick={() => setPlace(folder.id)}>
              {folder.kind === "project" ? <FolderKanban size={20}/> : <FolderClosed size={20} fill="currentColor"/>}<span>{folder.name}</span><ChevronRight size={20}/></button>)}
            {place !== undefined && choices.length === 0 && <p>{t(inProject || current ? "No folders in here" : "No folders in My files")}</p>}
          </div>
        </div>
          : <input ref={field} aria-label={t("Name")} value={value} maxLength={200} onChange={(event) => setValue(event.target.value)} autoFocus required/>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("Cancel")}</button>
        <button className="text-button" disabled={busy || (naming && !value.trim()) || unchanged}>
          {action.type === "purge" ? t("Delete forever") : action.type === "move" ? t("Move") : action.type === "name" ? t("OK") : t("Create")}
        </button></div>
    </form>
  </dialog>;
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
