import { useEffect, useId, useMemo, useRef, useState, type DragEvent } from "react";
import type { FilePickerOptions, FilePickerResult } from "@open-workspace/core/file-sending";
import { useLocale, useT } from "../i18n";
import { formatWhen, isMine, type WorkspaceFile } from "../model";
import { nameFilter } from "../names";
import { errorText, Modal, ProductIcon } from "../shell";
import { createFile, listFiles } from "../storage";
import { UserText } from "../text";
import { ChevronRight, Lock, Search, Upload as UploadIcon, X } from "../ui/icons";
import { uploadIcon, viewerFor } from "../uploads";
import { found, PICKER_TABS, remaining, rowsOf, toggle, trail, unchoosable, uploads, usable, type PickerTab } from "./picker-logic";
import "./file-picker.css";

/*
 * The one Drive picker of the workspace (OD3, decision 0093, point 5): every app that takes a file chooses it here.
 * After Google's file picker: the tabs Recent, My files, Shared with me, Shared drives and Upload, a search over all
 * of them, a list of rows, Cancel and Select at the bottom. Its size follows the Picker API's bounds, at most
 * 1051×650 and at least 566×350 where the window allows (docs/ui/drive.md, "The shared picker"). What it may choose is
 * the app's options; a file it may not choose says why instead of being left out, except for kinds the app does not
 * take. Upload puts files from the device into the folder the app names, `App/Place` in the uploader's Drive.
 */

export interface FilePickerProps extends FilePickerOptions {
  /** The dialog's title, as the app names the act: "Insert files using Drive". */
  title?: string;
  /** The label of the button that ends the choice: "Insert", "Add". Select by default. */
  action?: string;
  /**
   * Where Upload puts files: the app's place in the uploader's Drive, given by the app's own capability, as Chat's
   * upload preparation. Without it there is no Upload tab.
   */
  uploadFolder?: () => Promise<string>;
  /** The tab it opens on. Recent by default. */
  initialTab?: PickerTab;
  onPick(result: FilePickerResult<WorkspaceFile>): void;
  onClose(): void;
}

interface Uploading { key: string; name: string; state: "uploading" | "done" | "failed"; error?: string; id?: string }

export function FilePicker(props: FilePickerProps) {
  const { title, action, uploadFolder, initialTab = "recent", onPick, onClose, ...options } = props;
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const search = useRef<HTMLInputElement>(null);
  const device = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [failed, setFailed] = useState("");
  const [tab, setTab] = useState<PickerTab>(initialTab);
  const [folder, setFolder] = useState<string>();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [sent, setSent] = useState<Uploading[]>([]);
  const [dragging, setDragging] = useState(false);
  const offersUpload = uploads(options, Boolean(uploadFolder));
  const tabs = PICKER_TABS.filter((each) => each !== "upload" || offersUpload);

  const load = () => {
    setFailed("");
    return listFiles().then((all) => setFiles(usable(all)), (error: unknown) => setFailed(errorText(error)));
  };
  useEffect(() => { void load(); }, []);

  const byId = useMemo(() => new Map((files ?? []).map((file) => [file.id, file])), [files]);
  const searching = query.trim() !== "";
  const rows = useMemo(() => {
    if (!files) return undefined;
    if (searching) return found(files, options, nameFilter(query, locale));
    return tab === "upload" ? [] : rowsOf(tab, files, options, folder);
  }, [files, tab, folder, query, locale, options.kinds?.join(), options.folders]);
  const path = folder ? trail(files ?? [], folder) : [];
  const left = remaining(options, chosen);

  const open = (next: PickerTab) => { setTab(next); setFolder(undefined); setQuery(""); };
  const choose = (file: WorkspaceFile) => { if (!unchoosable(file, options, chosen)) setChosen((current) => toggle(current, file.id, options)); };
  const finish = (ids = chosen) => {
    const picked = ids.map((id) => byId.get(id)).filter((file): file is WorkspaceFile => Boolean(file));
    if (picked.length) onPick({ files: picked, uploaded: sent.filter((entry) => entry.id && ids.includes(entry.id)).map((entry) => entry.id!) });
  };

  /** Files from the device, into the app's folder, each chosen once it is there. */
  async function upload(list: FileList | File[] | null) {
    if (!list?.length || !uploadFolder) return;
    const given = options.multiple ? Array.from(list) : Array.from(list).slice(0, 1);
    const entries = given.map((file) => ({ key: crypto.randomUUID(), name: file.name, state: "uploading" as const, file }));
    setSent((current) => [...current, ...entries.map(({ file: _file, ...entry }) => entry)]);
    let target: string;
    try {
      target = await uploadFolder();
    } catch (error) {
      const keys = new Set<string>(entries.map((entry) => entry.key));
      setSent((current) => current.map((entry) => keys.has(entry.key) ? { ...entry, state: "failed", error: errorText(error) } : entry));
      return;
    }
    for (const entry of entries) {
      try {
        const viewer = viewerFor({ name: entry.name, mediaType: entry.file.type });
        const preview = viewer === "image" ? await import("../thumbnails").then((thumbs) => thumbs.imageThumbnail(entry.file)).catch(() => undefined) : undefined;
        const made = await createFile("upload", target, { name: entry.name, blob: entry.file, ...(preview ? { preview } : {}) });
        setFiles((current) => [...(current ?? []).filter((file) => file.id !== made.id), made]);
        setSent((current) => current.map((each) => each.key === entry.key ? { ...each, state: "done", id: made.id } : each));
        setChosen((current) => current.includes(made.id) ? current : toggle(current, made.id, options));
      } catch (error) {
        setSent((current) => current.map((each) => each.key === entry.key ? { ...each, state: "failed", error: errorText(error) } : each));
      }
    }
  }
  const drop = (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); setDragging(false); void upload(event.dataTransfer.files); };

  const why = (reason: ReturnType<typeof unchoosable>) => reason === "protected" ? t("workspace.picker.protected")
    : reason === "already" ? t("workspace.picker.already") : reason === "limit" ? t("workspace.picker.limitReached", { limit: options.limit ?? 0 }) : undefined;
  const where = (file: WorkspaceFile) => file.driveId ? byId.get(file.driveId)?.name ?? t("workspace.picker.drives")
    : file.shared ? t("workspace.picker.shared") : isMine(file) ? t("workspace.picker.mine") : file.owner?.name ?? "";

  // A function, not a component: a row keeps its element between renders, so a double click reaches it.
  const row = (file: WorkspaceFile) => {
    const opens = file.kind === "folder" || file.kind === "project";
    const reason = unchoosable(file, options, chosen);
    const selectable = !reason || reason === "limit" && chosen.includes(file.id);
    const checked = chosen.includes(file.id) || reason === "already";
    const Icon = file.kind === "upload" ? uploadIcon(file) : undefined;
    const label = why(reason === "kind" ? undefined : reason);
    const enter = () => { setFolder(file.id); setQuery(""); if (file.kind === "project") setTab("drives"); else if (tab === "recent") setTab(isMine(file) ? "mine" : "shared"); };
    return <li key={file.id} role="option" aria-selected={checked} aria-disabled={!opens && !selectable} className={`fp-row${checked ? " is-chosen" : ""}${!opens && !selectable ? " is-disabled" : ""}`}
      title={label ?? file.name} data-file={file.id}
      onClick={() => opens ? (file.kind === "folder" && options.folders && selectable ? choose(file) : enter()) : choose(file)}
      onDoubleClick={() => opens ? enter() : !options.multiple && selectable && finish([file.id])}>
      <span className="fp-check" aria-hidden>{checked ? "✓" : ""}</span>
      <span className="fp-icon">{Icon ? <Icon size={20}/> : <ProductIcon kind={file.kind} size={20}/>}</span>
      <span className="fp-name"><UserText>{file.name}</UserText>
        {label && <small className="fp-why">{reason === "protected" && <Lock size={12} aria-hidden/>}{label}</small>}</span>
      <span className="fp-where">{searching || tab === "recent" ? where(file) : file.owner && !isMine(file) ? file.owner.name ?? "" : t("workspace.picker.me")}</span>
      <span className="fp-when">{formatWhen(file.openedAt ?? file.savedAt ?? file.modifiedAt, locale)}</span>
      {opens && <button type="button" className="fp-open" aria-label={t("workspace.picker.openFolder", { name: file.name })} title={t("workspace.picker.openFolder", { name: file.name })}
        onClick={(event) => { event.stopPropagation(); enter(); }}><ChevronRight size={18}/></button>}
    </li>;
  };

  return <Modal labelledBy={titleId} className="fp-dialog" focus={search} onClose={onClose}>
    <header className="fp-head">
      <h2 id={titleId}>{title ?? t("workspace.picker.title")}</h2>
      <button type="button" className="fp-close" aria-label={t("workspace.picker.close")} title={t("workspace.picker.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <label className="fp-search"><Search size={20} aria-hidden/>
      <input ref={search} type="search" value={query} aria-label={t("workspace.picker.search")} placeholder={t("workspace.picker.search")} onChange={(event) => setQuery(event.target.value)}/>
    </label>
    <div className="fp-tabs" role="tablist" aria-label={t("workspace.picker.places")}>
      {tabs.map((each) => <button key={each} type="button" role="tab" aria-selected={!searching && tab === each} className="fp-tab" onClick={() => open(each)}>{t(`workspace.picker.${each}`)}</button>)}
    </div>
    {!searching && path.length > 0 && <nav className="fp-path" aria-label={t("workspace.picker.path")}>
      <button type="button" onClick={() => setFolder(undefined)}>{t(`workspace.picker.${tab}`)}</button>
      {path.map((entry) => <span key={entry.id}><ChevronRight size={16} aria-hidden/><button type="button" onClick={() => setFolder(entry.id)} aria-current={entry.id === folder ? "location" : undefined}><UserText>{entry.name}</UserText></button></span>)}
    </nav>}
    <div className="fp-body">
      {failed && <p role="alert" className="fp-status">{failed} <button type="button" className="fp-link" onClick={() => void load()}>{t("workspace.tryAgain")}</button></p>}
      {!failed && !searching && tab === "upload" ? <div className={`fp-upload${dragging ? " is-dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)} onDrop={drop}>
        <UploadIcon size={48} aria-hidden/>
        <p>{t("workspace.picker.dropHere")}</p>
        <button type="button" className="fp-primary" onClick={() => device.current?.click()}>{t("workspace.picker.browse")}</button>
        <input ref={device} type="file" hidden multiple={Boolean(options.multiple)} aria-label={t("workspace.picker.browse")} onChange={(event) => { void upload(event.target.files); event.target.value = ""; }}/>
        {sent.length > 0 && <ul className="fp-sent" aria-label={t("workspace.picker.uploads")}>
          {sent.map((entry) => <li key={entry.key} data-state={entry.state}><UserText>{entry.name}</UserText>
            <span role="status">{entry.state === "uploading" ? t("workspace.picker.uploading") : entry.state === "done" ? t("workspace.picker.uploaded") : entry.error}</span></li>)}
        </ul>}
      </div>
        : !failed && <ul className="fp-list" role="listbox" aria-label={t(`workspace.picker.${searching ? "results" : tab}`)} aria-multiselectable={Boolean(options.multiple)}>
          {!rows && <li className="fp-status" role="status">{t("workspace.picker.loading")}</li>}
          {rows?.map(row)}
          {rows && !rows.length && <li className="fp-status" role="status">{t(searching ? "workspace.picker.noMatches" : "workspace.picker.empty")}</li>}
        </ul>}
    </div>
    <footer className="fp-foot">
      <span className="fp-count" role="status">{chosen.length ? t("workspace.picker.chosen", { count: chosen.length }) : ""}{left !== undefined ? ` ${t("workspace.picker.left", { count: left })}` : ""}</span>
      <button type="button" className="fp-text" onClick={onClose}>{t("workspace.cancel")}</button>
      <button type="button" className="fp-primary" disabled={!chosen.length || sent.some((entry) => entry.state === "uploading")} onClick={() => finish()}>{action ?? t("workspace.picker.select")}</button>
    </footer>
  </Modal>;
}
