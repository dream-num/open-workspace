import { kindById } from "../apps";
import { isPicture, readPicture } from "../pictures";
import { Suspense, useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import type { FilePickerOptions, FilePickerResult } from "@open-workspace/core/file-sending";
import { useLocale, useT } from "../i18n";
import { formatWhen, isMine, type WorkspaceFile } from "../model";
import { nameFilter } from "../names";
import { errorText, Modal, ProductIcon } from "../shell";
import { createFile, listFiles } from "../storage";
import { UserText } from "../text";
import { ChevronRight, Folder, FolderKanban, Lock, RefreshCw, Search, Upload as UploadIcon, X } from "../ui/icons";
import { uploadIcon, uploadTone, viewerFor } from "../uploads";
import { acceptsMedia, DRAWN, drawnFor, found, moved, PICKER_TABS, remaining, room, rowsOf, tabOf, toggle, trail, unchoosable, unreached, uploads, usable, type PickerTab } from "./picker-logic";
import "./file-picker.css";

/*
 * The one Drive picker of the workspace (OD3, decision 0093, point 5): every app that takes a file chooses it here.
 * After Google's file picker: the tabs Recent, My files, Shared with me, Shared drives and Upload, a search over all
 * of them, a list of rows, Cancel and Select at the bottom. Its size follows the Picker API's bounds, at most
 * 1051×650 and at least 566×350 where the window allows (docs/ui/drive.md, "The shared picker"). What it may choose is
 * the app's options; a file it may not choose says why instead of being left out, except for kinds the app does not
 * take. Upload puts files from the device into the folder the app names, `App/Place` in the uploader's Drive; one that
 * did not arrive can be tried again. A long list is drawn as far as one has scrolled.
 *
 * By keyboard: the tabs and the list are each one stop of Tab, with the arrows inside. In the list Space chooses a
 * file, Enter chooses it and ends the choice, Enter or the arrow into it opens a folder, Backspace goes up, and the
 * focus follows into the folder and back to it. From the search, the down arrow goes to the list.
 */

export interface FilePickerProps extends FilePickerOptions {
  /** The dialog's title, as the app names the act: "Insert files using Drive". */
  title?: string;
  /** An app can further restrict existing files, for example by the filename its importer accepts. */
  acceptsFile?: (file: WorkspaceFile) => boolean;
  /** The label of the button that ends the choice: "Insert", "Add". Select by default. */
  action?: string;
  /**
   * Where Upload puts files: the app's place in the uploader's Drive, given by the app's own capability, as Chat's
   * upload preparation. Without it there is no Upload tab.
   */
  uploadFolder?: () => Promise<string | null>;
  /** Offer to attach an edited copy when just one picture is selected. */
  editPicture?: boolean;
  alternate?: { label: string; run(): void };
  /** The tab it opens on. Recent by default. */
  initialTab?: PickerTab;
  onPick(result: FilePickerResult<WorkspaceFile>): void;
  onClose(): void;
}

interface Uploading { key: string; name: string; file: File; state: "uploading" | "done" | "failed"; error?: string; id?: string }

export function FilePicker(props: FilePickerProps) {
  const { title, action, editPicture, alternate, acceptsFile, uploadFolder, initialTab = "recent", onPick, onClose, ...options } = props;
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
  const [editing, setEditing] = useState<WorkspaceFile>();
  const [sent, setSent] = useState<Uploading[]>([]);
  const [dragging, setDragging] = useState(false);
  const [over, setOver] = useState("");
  const [cursor, setCursor] = useState<string>();
  const [drawn, setDrawn] = useState({ view: "", count: DRAWN });
  const list = useRef<HTMLUListElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  // Set when the keyboard opens or leaves a folder: the focus goes to that row, or to the first.
  const refocus = useRef<{ id?: string }>(undefined);
  // Closed, the dialog starts no further upload.
  const live = useRef(true);
  const offersUpload = uploads(options, Boolean(uploadFolder));
  const tabs = PICKER_TABS.filter((each) => each !== "upload" || offersUpload);

  const reason = (error: unknown) => unreached(error) ? t("workspace.picker.unreached") : errorText(error);
  const load = () => {
    setFailed("");
    return listFiles().then((all) => setFiles(usable(all)), (error: unknown) => setFailed(reason(error)));
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const byId = useMemo(() => new Map((files ?? []).map((file) => [file.id, file])), [files]);
  const searching = query.trim() !== "";
  const rows = useMemo(() => {
    if (!files) return undefined;
    const available = acceptsFile ? files.filter((file) => file.kind === "folder" || file.kind === "project" || acceptsFile(file)) : files;
    if (searching) return found(available, options, nameFilter(query, locale));
    return tab === "upload" ? [] : rowsOf(tab, available, options, folder);
  }, [files, tab, folder, query, locale, options.kinds?.join(), options.mediaTypes?.join(), options.folders, acceptsFile]);
  const path = folder ? trail(files ?? [], folder) : [];
  // Uploads under way are chosen once they are there, so they keep their places until then.
  const held = [...chosen, ...sent.filter((entry) => entry.state === "uploading").map((entry) => entry.key)];
  const left = options.multiple ? remaining(options, held) : undefined;
  // Each view, a tab, a folder or a search, starts at its top with the first rows drawn.
  const view = JSON.stringify([tab, folder, query.trim()]);
  const count = drawn.view === view ? drawn.count : DRAWN;
  const shown = rows?.slice(0, count);
  const reached = shown?.some((file) => file.id === cursor) ? cursor : rows?.[0]?.id;

  const focusRow = (id: string | undefined) => {
    const element = id === undefined ? undefined : [...list.current?.children ?? []].find((each) => (each as HTMLElement).dataset.file === id);
    ((element ?? list.current) as HTMLElement | null)?.focus();
  };
  useEffect(() => { if (body.current) body.current.scrollTop = 0; }, [view]);
  useEffect(() => {
    if (!refocus.current || !rows) return;
    const at = Math.max(0, rows.findIndex((file) => file.id === refocus.current!.id));
    if (at >= count) { setDrawn({ view, count: drawnFor(at) }); return; }
    refocus.current = undefined;
    focusRow(rows[at]?.id);
  }, [rows, count]);
  const onScroll = () => {
    const element = body.current;
    if (element && rows && count < rows.length && element.scrollHeight - element.scrollTop - element.clientHeight < element.clientHeight) setDrawn({ view, count: count + DRAWN });
  };

  useEffect(() => {
    const strip = tabList.current;
    if (!strip) return;
    const reveal = () => strip.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const update = () => {
      const offset = Math.abs(strip.scrollLeft);
      strip.toggleAttribute("data-before", offset > 1);
      strip.toggleAttribute("data-after", offset + strip.clientWidth < strip.scrollWidth - 1);
    };
    const observer = new ResizeObserver(() => { reveal(); update(); });
    observer.observe(strip);
    strip.addEventListener("scroll", update);
    return () => { observer.disconnect(); strip.removeEventListener("scroll", update); };
  }, [tab, searching, offersUpload, locale]);

  const open = (next: PickerTab) => { setTab(next); setFolder(undefined); setQuery(""); };
  const choose = (file: WorkspaceFile) => { if (!unchoosable(file, options, held)) setChosen((current) => toggle(current, file.id, options)); };
  const finish = (ids = chosen) => {
    const picked = ids.map((id) => byId.get(id)).filter((file): file is WorkspaceFile => Boolean(file));
    if (picked.length) onPick({ files: picked, uploaded: sent.filter((entry) => entry.id && ids.includes(entry.id)).map((entry) => entry.id!) });
  };

  const enter = (file: WorkspaceFile) => {
    setFolder(file.id);
    setQuery("");
    if (searching || tab === "recent" || tab === "upload" || file.kind === "project") setTab(tabOf(files ?? [], file));
  };
  const opens = (file: WorkspaceFile) => file.kind === "folder" || file.kind === "project";
  const onListKey = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !rows) return;
    const at = rows.findIndex((file) => file.id === reached);
    const next = moved(event.key, at, rows.length);
    const file = rows[at];
    const into = getComputedStyle(event.currentTarget).direction === "rtl" ? "ArrowLeft" : "ArrowRight";
    if (next !== undefined) {
      setCursor(rows[next].id);
      if (next < count) focusRow(rows[next].id);
      else { refocus.current = { id: rows[next].id }; setDrawn({ view, count: drawnFor(next) }); }
    }
    else if (event.key === "Backspace" && folder) { refocus.current = { id: folder }; setFolder(path.at(-2)?.id); }
    else if (file && opens(file) && (event.key === "Enter" || event.key === into || event.key === " " && !(file.kind === "folder" && options.folders))) {
      refocus.current = {};
      enter(file);
    } else if (file && event.key === " ") choose(file);
    else if (file && event.key === "Enter" && (chosen.includes(file.id) || !unchoosable(file, options, held))) {
      if (!sent.some((entry) => entry.state === "uploading")) finish(chosen.includes(file.id) ? chosen : toggle(chosen, file.id, options));
    } else return;
    event.preventDefault();
  };
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const turned = getComputedStyle(event.currentTarget).direction === "rtl";
    const key = event.key === (turned ? "ArrowLeft" : "ArrowRight") ? "ArrowDown" : event.key === (turned ? "ArrowRight" : "ArrowLeft") ? "ArrowUp" : event.key;
    const next = event.key === "ArrowDown" || event.key === "ArrowUp" ? undefined : moved(key, tabs.indexOf(tab), tabs.length);
    if (next === undefined) return;
    event.preventDefault();
    open(tabs[next]);
    (tabList.current?.children[next] as HTMLElement | undefined)?.focus();
  };

  /** Files from the device, into the app's folder, each chosen once it is there; those there is no room for stay out. */
  async function upload(brought: FileList | File[] | null) {
    if (!brought?.length || !uploadFolder) return;
    if (Array.from(brought).some((file) => !acceptsMedia(file.type, options.mediaTypes))) {
      setOver(t("workspace.picker.unsupportedMedia"));
      return;
    }
    const given = Array.from(brought).slice(0, room(options, held, brought.length));
    const skipped = brought.length - given.length;
    setOver(skipped ? options.multiple || !given.length ? t("workspace.picker.notUploaded", { count: skipped, limit: options.limit ?? 0 }) : t("workspace.picker.oneOnly") : "");
    if (!given.length) return;
    const entries = given.map((file) => ({ key: crypto.randomUUID(), name: file.name, state: "uploading" as const, file }));
    setSent((current) => [...current, ...entries]);
    await bring(entries);
  }

  /** One that did not arrive, again, if there is still room for it. */
  function again(entry: Uploading) {
    const fits = room(options, held, 1) > 0;
    setOver(fits ? "" : t("workspace.picker.limitReached", { limit: options.limit ?? 0 }));
    if (!fits) return;
    setSent((current) => current.map((each) => each.key === entry.key ? { ...each, state: "uploading", error: undefined } : each));
    void bring([entry]);
  }

  async function bring(entries: Uploading[]) {
    let target: string | null;
    try {
      target = await uploadFolder!();
    } catch (error) {
      const keys = new Set<string>(entries.map((entry) => entry.key));
      setSent((current) => current.map((entry) => keys.has(entry.key) ? { ...entry, state: "failed", error: reason(error) } : entry));
      return;
    }
    for (const entry of entries) {
      if (!live.current) return;
      try {
        const viewer = viewerFor({ name: entry.name, mediaType: entry.file.type });
        const preview = viewer === "image" ? await import("../thumbnails").then((thumbs) => thumbs.imageThumbnail(entry.file)).catch(() => undefined) : undefined;
        const made = await createFile("upload", target, { name: entry.name, blob: entry.file, ...(preview ? { preview } : {}) });
        setFiles((current) => [...(current ?? []).filter((file) => file.id !== made.id), made]);
        setSent((current) => current.map((each) => each.key === entry.key ? { ...each, state: "done", id: made.id } : each));
        setChosen((current) => current.includes(made.id) ? current : toggle(current, made.id, options));
      } catch (error) {
        setSent((current) => current.map((each) => each.key === entry.key ? { ...each, state: "failed", error: reason(error) } : each));
      }
    }
  }
  const drop = (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); setDragging(false); void upload(event.dataTransfer.files); };

  const why = (reason: ReturnType<typeof unchoosable>) => reason === "protected" ? t("workspace.picker.protected")
    : reason === "already" ? t("workspace.picker.already") : reason === "limit" ? t("workspace.picker.limitReached", { limit: options.limit ?? 0 }) : undefined;
  const where = (file: WorkspaceFile) => file.driveId ? byId.get(file.driveId)?.name ?? t("workspace.picker.drives")
    : file.shared ? t("workspace.picker.shared") : isMine(file) ? t("workspace.picker.mine") : file.owner?.name ?? "";

  // A function, not a component: a row keeps its element between renders, so a double click reaches it.
  const row = (file: WorkspaceFile, at: number) => {
    const container = opens(file);
    const reason = unchoosable(file, options, held);
    const selectable = !reason;
    const checked = chosen.includes(file.id) || reason === "already";
    const Icon = file.kind === "upload" ? uploadIcon(file) : file.kind === "project" ? FolderKanban : file.kind === "folder" ? Folder : undefined;
    const label = why(reason === "kind" ? undefined : reason);
    return <li key={file.id} role="option" aria-posinset={at + 1} aria-setsize={rows?.length} aria-selected={checked} aria-disabled={!container && !selectable} className={`fp-row${checked ? " is-chosen" : ""}${!container && !selectable ? " is-disabled" : ""}`}
      title={label ?? file.name} data-file={file.id} tabIndex={file.id === reached ? 0 : -1} onFocus={() => setCursor(file.id)}
      onClick={() => container ? (file.kind === "folder" && options.folders && selectable ? choose(file) : enter(file)) : choose(file)}
      onDoubleClick={() => container ? enter(file) : !options.multiple && selectable && finish([file.id])}>
      <span className="fp-check" aria-hidden>{checked ? "✓" : ""}</span>
      <span className="fp-icon">{Icon ? <Icon size={20} className={container ? "fp-folder" : `fp-tone-${uploadTone(file)}`} filled={container} aria-hidden/> : <ProductIcon kind={file.kind} size={20}/>}</span>
      <span className="fp-name"><UserText>{file.name}</UserText>
        {container && <span className="sr-only">{t(file.kind === "project" ? "workspace.picker.drive" : "workspace.picker.path")}</span>}
        {label && <small className="fp-why">{reason === "protected" && <Lock size={12} aria-hidden/>}{label}</small>}</span>
      <span className="fp-where">{searching || tab === "recent" ? where(file) : file.owner && !isMine(file) ? file.owner.name ?? "" : t("workspace.picker.me")}</span>
      <span className="fp-when">{formatWhen(file.openedAt ?? file.savedAt ?? file.modifiedAt, locale)}</span>
      {container && <button type="button" tabIndex={-1} className="fp-open" aria-label={t("workspace.picker.openFolder", { name: file.name })} title={t("workspace.picker.openFolder", { name: file.name })}
        onClick={(event) => { event.stopPropagation(); enter(file); }}><ChevronRight size={18}/></button>}
    </li>;
  };

  const selected = editPicture && chosen.length === 1 ? byId.get(chosen[0]) : undefined;
  const Editor = kindById("image")?.PictureEditor;
  if (editing && Editor && uploadFolder) return <Suspense fallback={null}>
    <Editor file={editing} onClose={() => setEditing(undefined)} onApply={async bytes => {
      const stem = editing.name.replace(/\.[^.]+$/, "");
      const name = t("workspace.picture.edited", { name: stem }) + (bytes.type === "image/jpeg" ? ".jpg" : ".png");
      const preview = await import("../thumbnails").then(thumbs => thumbs.imageThumbnail(bytes)).catch(() => undefined);
      const copy = await createFile("upload", await uploadFolder(), { name, blob: new File([bytes], name, { type: bytes.type }), preview });
      onPick({ files: [copy], uploaded: [copy.id] });
    }} />
  </Suspense>;
  return <Modal labelledBy={titleId} className="fp-dialog" focus={search} onClose={onClose}>
    <header className="fp-head">
      <h2 id={titleId}>{title ?? t("workspace.picker.title")}</h2>
      <button type="button" className="fp-close" aria-label={t("workspace.picker.close")} title={t("workspace.picker.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <label className="fp-search"><Search size={20} aria-hidden/>
      <input ref={search} type="search" value={query} aria-label={t("workspace.picker.search")} placeholder={t("workspace.picker.search")} onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => { if (event.key === "ArrowDown" && rows?.length) { event.preventDefault(); focusRow(reached); } }}/>
    </label>
    <div ref={tabList} className="fp-tabs" role="tablist" aria-label={t("workspace.picker.places")} onKeyDown={onTabKey}>
      {tabs.map((each) => <button key={each} type="button" role="tab" id={`${titleId}-${each}`} aria-controls={`${titleId}-panel`} aria-selected={!searching && tab === each}
        tabIndex={tab === each ? 0 : -1} className="fp-tab" onClick={() => open(each)}>{t(`workspace.picker.${each}`)}</button>)}
    </div>
    {!searching && path.length > 0 && <nav className="fp-path" aria-label={t("workspace.picker.path")}>
      <button type="button" onClick={() => setFolder(undefined)}>{t(`workspace.picker.${tab}`)}</button>
      {path.map((entry) => <span key={entry.id}><ChevronRight size={16} aria-hidden/><button type="button" onClick={() => setFolder(entry.id)} aria-current={entry.id === folder ? "location" : undefined}><UserText>{entry.name}</UserText></button></span>)}
    </nav>}
    <div ref={body} className="fp-body" onScroll={onScroll} role="tabpanel" id={`${titleId}-panel`} {...(searching ? { "aria-label": t("workspace.picker.results") } : { "aria-labelledby": `${titleId}-${tab}` })}>
      {failed && <p role="alert" className="fp-status">{failed} <button type="button" className="fp-link" onClick={() => void load()}>{t("workspace.tryAgain")}</button></p>}
      {!failed && !searching && tab === "upload" ? <div className={`fp-upload${dragging ? " is-dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)} onDrop={drop}>
        <UploadIcon size={48} aria-hidden/>
        <p>{t("workspace.picker.dropHere")}</p>
        <button type="button" className="fp-primary" onClick={() => device.current?.click()}>{t("workspace.picker.browse")}</button>
        <input ref={device} type="file" accept={options.mediaTypes?.join(",")} hidden multiple={Boolean(options.multiple)} aria-label={t("workspace.picker.browse")} onChange={(event) => { void upload(event.target.files); event.target.value = ""; }}/>
        {over && <p className="fp-over" role="status">{over}</p>}
        {sent.length > 0 && <ul className="fp-sent" aria-label={t("workspace.picker.uploads")}>
          {sent.map((entry) => <li key={entry.key} data-state={entry.state}><UserText>{entry.name}</UserText>
            {entry.state === "failed" && <button type="button" className="fp-link fp-again" aria-label={t("workspace.picker.again", { name: entry.name })} onClick={() => again(entry)}><RefreshCw size={16} aria-hidden/>{t("workspace.tryAgain")}</button>}
            <span role="status">{entry.state === "uploading" ? t("workspace.picker.uploading") : entry.state === "done" ? t("workspace.picker.uploaded") : entry.error}</span></li>)}
        </ul>}
      </div>
        : !failed && <>
          <ul ref={list} className="fp-list" role="listbox" aria-label={t(`workspace.picker.${searching ? "results" : tab}`)} aria-multiselectable={Boolean(options.multiple)} aria-busy={!rows}
            tabIndex={rows?.length ? -1 : 0} onKeyDown={onListKey}>{shown?.map(row)}</ul>
          <p className="fp-status" role="status" hidden={Boolean(rows?.length)}>{!rows ? t("workspace.picker.loading") : rows.length ? "" : t(searching ? "workspace.picker.noMatches" : "workspace.picker.empty")}</p>
        </>}
    </div>
    <footer className="fp-foot">
      <span className="fp-count" role="status">{[chosen.length ? t("workspace.picker.chosen", { count: chosen.length }) : "", left !== undefined ? t("workspace.picker.left", { count: left }) : ""].filter(Boolean).join(" · ")}</span>
      {alternate && <button type="button" className="fp-text" onClick={alternate.run}>{alternate.label}</button>}
      {Editor && selected && uploadFolder && isPicture(selected) && !selected.protected && !sent.some(e => e.state === "uploading") &&
        <button type="button" className="fp-text" onClick={() => setEditing(selected)}>{t("workspace.picture.edit")}</button>}
      <button type="button" className="fp-text" onClick={onClose}>{t("workspace.cancel")}</button>
      <button type="button" className="fp-primary" disabled={!chosen.length || sent.some((entry) => entry.state === "uploading")} onClick={() => finish()}>{action ?? t("workspace.picker.select")}</button>
    </footer>
  </Modal>;
}

/** A single result from Drive or the device. The media module supplies the same transform controls as Drive's Edit. */
export function PicturePicker({ title, ratio, alternate, onPick, onClose }: {
  title?: string;
  ratio?: number;
  alternate?: FilePickerProps["alternate"];
  onPick(bytes: Blob): Promise<void>;
  onClose(): void;
}) {
  const t = useT();
  const [file, setFile] = useState<WorkspaceFile>();
  const [error, setError] = useState("");
  const Editor = kindById("image")?.PictureEditor;
  async function select(source: WorkspaceFile) {
    if (Editor) return setFile(source);
    try {
      const bytes = await readPicture(source);
      if (!bytes || !["image/jpeg", "image/png", "image/webp"].includes(bytes.type)) throw new Error(t("workspace.picker.unreached"));
      await onPick(bytes);
    } catch (e) { setError(errorText(e)); }
  }
  if (file && Editor) return <Suspense fallback={null}><Editor file={file} ratio={ratio} onApply={onPick} onClose={() => setFile(undefined)} /></Suspense>;
  return <FilePicker alternate={alternate} title={error || title || t("workspace.picture.choose")} kinds={["upload", "image"]} acceptsFile={isPicture}
    mediaTypes={["image/*"]} uploadFolder={async () => null} onPick={({ files }) => void select(files[0])} onClose={onClose} />;
}
