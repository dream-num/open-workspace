import { Database, File, FileText, FileType, FolderClosed, FolderKanban, HardDrive, Presentation, ScrollText, Shapes, Table2, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "./i18n";
import { ancestry, isContainer, isTrashed, type Kind, type OfficeKind, type WorkspaceFile } from "./model";

/** Pieces shared by the file manager, the product home pages and the editor shell. */

export const kindIcons = {
  doc: FileText, smartdoc: ScrollText, sheet: Table2, slide: Presentation, base: Database, board: Shapes, pdf: FileType,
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

export function KindIcon({ kind, size = 18 }: { kind: Kind; size?: number }) {
  const Icon = kindIcons[kind];
  return <span className={`kind-icon ${kind}`}><Icon size={size} strokeWidth={1.8} aria-hidden /></span>;
}

/** The solid product mark: a sheet-shaped tile in the product color with a white glyph. */
export function ProductIcon({ kind, size = 24 }: { kind: OfficeKind | "drive"; size?: number }) {
  const Icon = kind === "drive" ? HardDrive : kindIcons[kind];
  return <span className={`product-icon product-${kind}`} style={{ width: size, height: size }} aria-hidden>
    <span style={{ width: Math.round(size * .8), height: size, borderRadius: Math.max(2, Math.round(size * .13)) }}>
      <Icon size={Math.round(size * .56)} strokeWidth={2}/>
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

export type Action = { type: "name" | "move" | "delete"; file: WorkspaceFile } | { type: "folder" } | { type: "project" };

export function FileDialog({ action, files, onClose, onSubmit }: {
  action: Action; files: WorkspaceFile[]; onClose: () => void; onSubmit: (value: string) => Promise<void>;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(action.type === "name" ? action.file.name : action.type === "move" ? action.file.parentId ?? "" : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const titles = { name: "Rename file", move: "Move file", delete: "Delete permanently?", folder: "New folder", project: "New project" };
  const naming = action.type === "name" || action.type === "folder" || action.type === "project";

  useEffect(() => { dialog.current?.showModal(); }, []);
  // Destinations are listed by path: the folders of My files first, then each project with its folders.
  const trail = (file: WorkspaceFile) => [...ancestry(files, file), file];
  const moveOptions = action.type === "move" ? files.filter((file) => isContainer(file.kind) && !isTrashed(files, file)
    && file.id !== action.file.id && !ancestry(files, file).some((parent) => parent.id === action.file.id))
    .map((file) => ({ file, inProject: trail(file)[0].kind === "project", path: trail(file).map((parent) => parent.name).join(" / ") }))
    .sort((left, right) => Number(left.inProject) - Number(right.inProject) || left.path.localeCompare(right.path)) : [];
  return <dialog ref={dialog} onCancel={onClose} aria-labelledby="dialog-title">
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit(value.trim()); onClose(); } catch (error) { setError(errorText(error)); setBusy(false); }
    }}>
      <div className="dialog-head"><h2 id="dialog-title">{t(titles[action.type])}</h2><button type="button" className="icon-button" onClick={onClose} aria-label={t("Close")}><X size={18}/></button></div>
      {action.type === "delete" ? <p>{(() => {
        const [before, after] = t(isContainer(action.file.kind) ? "This permanently deletes {0} and everything in it from this workspace."
          : "This permanently deletes {0} from this workspace.").split("{0}");
        return <>{before}<strong>{action.file.name}</strong>{after}</>;
      })()}</p>
        : action.type === "move" ? <label>{t("Destination")}<select value={value} onChange={(event) => setValue(event.target.value)} autoFocus>
          <option value="">{t("My files")}</option>
          {moveOptions.map(({ file, path }) => <option key={file.id} value={file.id}>{path}</option>)}
        </select></label>
          : <label>{t("Name")}<input value={value} maxLength={200} onChange={(event) => setValue(event.target.value)} autoFocus required /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="secondary" onClick={onClose}>{t("Cancel")}</button>
        <button className={action.type === "delete" ? "danger" : "primary"} disabled={busy || (naming && !value.trim())}>
          {action.type === "delete" ? t("Delete permanently") : action.type === "move" ? t("Move") : action.type === "folder" ? t("Create folder")
            : action.type === "project" ? t("Create project") : t("Save name")}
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
