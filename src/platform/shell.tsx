import { ArrowLeft, ChevronRight, File, FolderClosed, FolderKanban, Grip, HardDrive } from "./ui/icons";
import { lazy, Suspense, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import type { ModalProps, PopoverProps } from "./overlays";
import { appFor, apps, type AppManifest } from "./apps";
import { useT } from "./i18n";
import { ancestry, isContainer, isTrashed, type WorkspaceFile } from "./model";

/** Pieces shared by the file manager, the app home pages and the editor shell. */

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

/**
 * The "new" plus of this workspace: one rounded plus, running from the teal of the Univer mark through its
 * blue to its indigo. One shape and one blend, so it stays a plus at 16 pixels.
 */
export function NewMark({ size }: { size: number }) {
  // Each drawing names its own blend: one in a drawing that is not shown paints nothing for the others.
  const blend = useId();
  return <svg className="new-mark" width={size} height={size} viewBox="0 0 72 72" aria-hidden>
    <defs>
      <linearGradient id={blend} x1="14" y1="14" x2="58" y2="58" gradientUnits="userSpaceOnUse">
        <stop stopColor="#00B197"/><stop offset=".5" stopColor="#0492ED"/><stop offset="1" stopColor="#0B00D0"/>
      </linearGradient>
    </defs>
    <path fill={`url(#${blend})`} d="M36 12a5.5 5.5 0 0 1 5.5 5.5v13h13a5.5 5.5 0 0 1 0 11h-13v13a5.5 5.5 0 0 1-11 0v-13h-13a5.5 5.5 0 0 1 0-11h13v-13A5.5 5.5 0 0 1 36 12z"/>
  </svg>;
}

/** Where an app lives. The home app has the addresses no other app claims, starting with the bare one. */
export const appPath = (app: AppManifest) => app.home ? "#/" : `#/${app.id}`;

/**
 * An app's mark, named by the app or by a kind of file it makes: the app's own drawing when it has one,
 * otherwise a soft tile in a tint of the app color with the icon in a deeper shade of it.
 */
export function ProductIcon({ kind, size = 24 }: { kind: string; size?: number }) {
  const app = appFor(kind);
  if (app?.Mark) return <span className="product-icon" style={{ width: size, height: size }} aria-hidden><app.Mark size={size}/></span>;
  const Icon = app?.icon ?? File;
  // In a list or a menu the mark is too small for a tile: there the glyph stands alone, in the app color.
  const bare = size < 22;
  return <span className={`product-icon ${bare ? "bare" : ""}`} style={{ width: size, height: size, "--product": app?.color } as CSSProperties} aria-hidden>
    <span style={{ borderRadius: Math.max(3, Math.round(size * .28)) }}>
      <Icon size={bare ? size : Math.round(size * .58)} strokeWidth={2}/>
    </span>
  </span>;
}

// The layers over a page are built on Base UI, which is loaded apart from the first page. The download starts
// here, alongside that page, so a menu is ready by the time anyone reaches for one.
const overlays = import("./overlays");
const PopoverMenu = lazy(() => overlays.then((module) => ({ default: module.PopoverMenu })));
const ModalDialog = lazy(() => overlays.then((module) => ({ default: module.ModalDialog })));

/**
 * A dialog over a dimmed page. It is drawn where it is used, so the page's own colors and type apply to it,
 * and shows as soon as the code for the layers has arrived, which is normally before anyone can ask for one.
 */
export function Modal(props: Omit<ModalProps, "place">) {
  const place = useRef<HTMLSpanElement>(null);
  return <span ref={place} className="dialog-place">
    <Suspense fallback={null}><ModalDialog {...props} place={place}/></Suspense>
  </span>;
}

/**
 * A button that opens a small menu of the buttons and links given as children. Until the menu's code has
 * arrived the button is shown plain; pressed that early, it opens the menu as soon as it can.
 */
export function Popover(props: PopoverProps) {
  const [wanted, setWanted] = useState(false);
  const { icon, label, className = "", title } = props;
  return <Suspense fallback={<span className={`popover ${className}`}>
    <button type="button" className="popover-trigger" aria-label={label} title={title ?? label} aria-haspopup="dialog" aria-expanded="false"
      onClick={() => setWanted(true)}>{icon}</button>
  </span>}>
    <PopoverMenu {...props} startOpen={wanted}/>
  </Suspense>;
}

/**
 * The apps behind the nine-dot button, laid out as in Google's launcher: a tinted panel around a lighter card of
 * tiles, three to a row. It closes when an app is chosen, on Escape, and on a click anywhere else.
 */
export function AppsLauncher({ current }: { current: string }) {
  const t = useT();
  return <Popover className="apps" label={t("Apps")} icon={<Grip size={24}/>} offset={8}>
    <div className="apps-card">
      {apps().map((app) => <a key={app.id} href={appPath(app)} aria-current={app.id === current ? "page" : undefined}>
        <ProductIcon kind={app.id} size={40}/><span>{t(app.name)}</span>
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
  const field = useRef<HTMLInputElement>(null);
  const naming = action.type === "name" || action.type === "folder" || action.type === "project";
  const [value, setValue] = useState(action.type === "name" ? action.file.name
    : action.type === "folder" ? t("Untitled folder") : action.type === "project" ? t("Untitled project") : "");
  // Where the move dialog is looking: `undefined` lists My files and the projects, `null` is the top of My files.
  const [place, setPlace] = useState<string | null | undefined>(action.type === "move" ? action.files[0].parentId : undefined);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // The name is selected whole, ready to be typed over, once the dialog has put the focus in the field.
  useEffect(() => {
    const select = window.setTimeout(() => field.current?.select(), 0);
    return () => window.clearTimeout(select);
  }, []);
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
  return <Modal className="file-dialog" labelledBy="dialog-title" onClose={onClose} focus={field}>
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
  </Modal>;
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
