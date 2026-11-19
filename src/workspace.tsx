import { ArrowDownToLine, ArrowLeft, ArrowUpRight, Check, ChevronRight, Clock3, Database, Ellipsis,
  File, FileText, FileType, Shapes, Folder, FolderClosed, FolderInput, Grid2X2, HardDrive, House, LayoutGrid, List,
  Menu, Pencil, Plus, Presentation, Search, Star, Table2, Trash2, Upload, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { ancestry, formatBytes, formatDate, isOffice, isTrashed, kinds, officeKinds,
  type Kind, type OfficeKind, type WorkspaceFile } from "./model";
import { createFile, deleteFile, listFiles, readContent, subscribe, updateFile } from "./storage";
import { templateById, templates } from "./templates";
import { setLocale, useLocale, useT } from "./i18n";

const Editor = lazy(() => import("./editors/editor"));
const kindIcons = { doc: FileText, sheet: Table2, slide: Presentation, base: Database, board: Shapes, pdf: FileType, folder: FolderClosed, upload: File };
const quickHints: Record<OfficeKind, string> = {
  doc: "Write and format", sheet: "Organize and calculate", slide: "Design and present",
  base: "Track records and views", board: "Sketch and brainstorm", pdf: "Annotate and assemble",
};
const sections = [
  { path: "/", name: "Home", icon: House },
  { path: "/files", name: "My files", icon: FolderClosed },
  { path: "/recent", name: "Recent", icon: Clock3 },
  { path: "/starred", name: "Starred", icon: Star },
  { path: "/trash", name: "Trash", icon: Trash2 },
];

/** "New document" in English and "新建文档" in Chinese, which joins without a space and has no letter case. */
function phrase(t: (text: string) => string, verb: string, noun: string) {
  if (t(verb) !== verb) return `${t(verb)}${t(noun)}`;
  return `${verb} ${/^[A-Z]{2}/.test(noun) ? noun : noun.toLowerCase()}`;
}

const getRoute = () => window.location.hash.slice(1) || "/";
const filePath = (file: WorkspaceFile) => `#/${file.kind === "folder" ? "folder" : "file"}/${file.id}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function KindIcon({ kind, size = 18 }: { kind: Kind; size?: number }) {
  const Icon = kindIcons[kind];
  return <span className={`kind-icon ${kind}`}><Icon size={size} strokeWidth={1.8} aria-hidden /></span>;
}

function Popover({ icon, label, children, className }: {
  icon: ReactNode; label: string; children: ReactNode; className?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function close(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node) && ref.current) ref.current.open = false;
    }
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, []);
  return <details className={`popover ${className ?? ""}`} ref={ref} onKeyDown={(event) => {
    if (event.key === "Escape" && ref.current) {
      ref.current.open = false;
      ref.current.querySelector("summary")?.focus();
    }
  }}>
    <summary aria-label={label} title={label}>{icon}</summary>
    <div className="popover-items" onClick={(event) => {
      if ((event.target as HTMLElement).closest("button, a") && ref.current) ref.current.open = false;
    }}>{children}</div>
  </details>;
}

function FileArt({ kind, templateId, title, preview }: { kind: Kind; templateId?: string; title: string; preview?: string }) {
  const template = templateById(templateId);
  // Base, Board and PDF have no miniature preview yet; they show their product icon instead.
  if (kind !== "doc" && kind !== "sheet" && kind !== "slide") {
    const Illustration = kind === "folder" ? Folder : kindIcons[kind];
    return <div className={`file-art art-${kind}`} aria-hidden><Illustration size={49} strokeWidth={1.2}/></div>;
  }
  return <div className={`file-art art-${kind} art-${template?.style ?? "fern"}`} aria-hidden>
    {kind === "doc" && <div className="mini-doc">
      <strong>{title}</strong>
      {(preview !== undefined ? preview.split("\n") : template?.lines?.slice(1))?.slice(0, 6).map((line, index) =>
        <span key={index}>{line}</span>)}
    </div>}
    {kind === "sheet" && <div className="mini-sheet"><table><tbody>
      {(preview ? preview.split("\n").map((line) => line.split("\t")) : template?.rows ?? Array.from({ length: 4 }, () => ["", "", "", ""]))
        .slice(0, 6).map((row, index) => <tr key={index}>{row.slice(0, 5).map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}
    </tbody></table></div>}
    {kind === "slide" && <div className="mini-slide"><strong>{preview?.split("\n")[0] || template?.slides?.[0]?.title || title}</strong>
      <span>{template?.slides?.[0]?.subtitle}</span><i /></div>}
  </div>;
}

type Action = { type: "name" | "move" | "delete"; file: WorkspaceFile } | { type: "folder" };

function FileDialog({ action, files, onClose, onSubmit }: {
  action: Action; files: WorkspaceFile[]; onClose: () => void; onSubmit: (value: string) => Promise<void>;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(action.type === "name" ? action.file.name : action.type === "move" ? action.file.parentId ?? "" : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const titles = { name: "Rename file", move: "Move file", delete: "Delete permanently?", folder: "New folder" };

  useEffect(() => { dialog.current?.showModal(); }, []);
  const moveOptions = action.type === "move" ? files.filter((file) => file.kind === "folder" && !isTrashed(files, file)
    && file.id !== action.file.id && !ancestry(files, file).some((parent) => parent.id === action.file.id)) : [];
  return <dialog ref={dialog} onCancel={onClose} aria-labelledby="dialog-title">
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit(value.trim()); onClose(); } catch (error) { setError(errorText(error)); setBusy(false); }
    }}>
      <div className="dialog-head"><h2 id="dialog-title">{t(titles[action.type])}</h2><button type="button" className="icon-button" onClick={onClose} aria-label={t("Close")}><X size={18}/></button></div>
      {action.type === "delete" ? <p>This permanently deletes <strong>{action.file.name}</strong>{action.file.kind === "folder" ? " and everything in it" : ""} from this workspace.</p>
        : action.type === "move" ? <label>{t("Destination")}<select value={value} onChange={(event) => setValue(event.target.value)} autoFocus>
          <option value="">{t("My files")}</option>
          {moveOptions.map((file) => <option key={file.id} value={file.id}>{[...ancestry(files, file), file].map((parent) => parent.name).join(" / ")}</option>)}
        </select></label>
          : <label>{t("Name")}<input value={value} maxLength={200} onChange={(event) => setValue(event.target.value)} autoFocus required /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="secondary" onClick={onClose}>{t("Cancel")}</button>
        <button className={action.type === "delete" ? "danger" : "primary"} disabled={busy || ((action.type === "name" || action.type === "folder") && !value.trim())}>
          {action.type === "delete" ? t("Delete permanently") : action.type === "move" ? t("Move") : action.type === "folder" ? t("Create folder") : t("Save name")}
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

function UploadPreview({ file, back }: { file: WorkspaceFile; back: string }) {
  const t = useT();
  const [blob, setBlob] = useState<Blob>();
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    void Promise.all([readContent(file.id), updateFile(file.id, { openedAt: Date.now() })]).then(([stored]) => {
      if (!live) return;
      if (!(stored instanceof Blob)) throw new Error("The uploaded file is unavailable.");
      setBlob(stored);
      if (/^image\/(?!svg\+xml)/.test(stored.type)) {
        objectUrl = URL.createObjectURL(stored);
        setUrl(objectUrl);
      }
    }).catch((error: unknown) => { if (live) setError(errorText(error)); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id]);
  return <main className="message upload-page">
    <a className="secondary" href={back}><ArrowLeft size={16}/> {t("Back to files")}</a>
    <KindIcon kind="upload" size={24}/><h1>{file.name}</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {url && <img src={url} alt={file.name} />}
    <p>{formatBytes(file.size ?? 0)}</p>
    <button type="button" className="primary" disabled={!blob} onClick={() => { if (blob) download(blob, file.name); }}><ArrowDownToLine size={16}/> {t("Download")}</button>
  </main>;
}

export function App() {
  const locale = useLocale();
  const t = useT();
  const [route, setRoute] = useState(getRoute);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Kind | "all">("all");
  const [sort, setSort] = useState("activity");
  const [view, setView] = useState(() => localStorage.getItem("open-workspace:view") === "list" ? "list" : "grid");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [action, setAction] = useState<Action>();
  const [navOpen, setNavOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let pass = 0;
    function reload() {
      const version = ++pass;
      void listFiles().then((current) => { if (pass === version) setFiles(current); })
        .catch((error: unknown) => { if (pass === version) setError(errorText(error)); });
    }
    reload();
    const unsubscribe = subscribe(reload);
    return () => { pass++; unsubscribe(); };
  }, []);
  useEffect(() => {
    const change = () => {
      setRoute(getRoute());
      setQuery("");
      setFilter("all");
      setSort("activity");
      setNavOpen(false);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3300);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && search.current) {
        event.preventDefault();
        search.current.focus();
      }
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);

  const [, page, id] = route.split("/");
  const all = files ?? [];
  const selected = page === "file" || page === "folder" ? all.find((file) => file.id === id && !isTrashed(all, file)) : undefined;
  const parents = selected ? ancestry(all, selected) : [];
  const parentId = page === "folder" ? selected?.id ?? null : null;
  const product = officeKinds.find((kind) => page === kind);
  const trash = page === "trash";

  async function perform(operation: () => Promise<unknown>, message?: string) {
    setError("");
    try { await operation(); if (message) setNotice(message); } catch (error) { setError(errorText(error)); }
  }

  function create(kind: OfficeKind, templateId?: string) {
    const template = templateById(templateId);
    return perform(async () => {
      const file = await createFile(kind, parentId, { templateId, name: template?.name });
      window.location.hash = filePath(file);
    });
  }

  async function saveAction(value: string) {
    if (!action) return;
    if (action.type === "folder") {
      await createFile("folder", parentId, { name: value });
      setNotice("Folder created");
    } else if (action.type === "name") {
      await updateFile(action.file.id, { name: value });
      setNotice("Name saved");
    } else if (action.type === "move") {
      await updateFile(action.file.id, { parentId: value || null });
      setNotice("File moved");
    } else {
      await deleteFile(action.file.id);
      setNotice("File deleted");
    }
  }

  function fileMenu(file: WorkspaceFile) {
    return <Popover label={`Actions for ${file.name}`} icon={<Ellipsis size={19}/>}>
      {trash ? <>
        <button onClick={() => void perform(() => updateFile(file.id, { trashedAt: undefined }), "File restored")}><ArrowLeft size={16}/> {t("Restore")}</button>
        <button className="destructive" onClick={() => setAction({ type: "delete", file })}><Trash2 size={16}/> {t("Delete permanently")}</button>
      </> : <>
        <a href={filePath(file)}><ArrowUpRight size={16}/> {t("Open")}</a>
        <button onClick={() => setAction({ type: "name", file })}><Pencil size={16}/> {t("Rename")}</button>
        <button onClick={() => setAction({ type: "move", file })}><FolderInput size={16}/> {t("Move to folder")}</button>
        <button onClick={() => void perform(() => updateFile(file.id, { starred: !file.starred }), file.starred ? "Star removed" : "File starred")}><Star size={16}/> {file.starred ? t("Remove star") : t("Add star")}</button>
        {file.kind === "upload" && <button onClick={() => void perform(async () => {
          const blob = await readContent(file.id);
          if (!(blob instanceof Blob)) throw new Error("The uploaded file is unavailable.");
          download(blob, file.name);
        })}><ArrowDownToLine size={16}/> {t("Download")}</button>}
        <button className="destructive" onClick={() => void perform(() => updateFile(file.id, { trashedAt: Date.now() }), "Moved to Trash")}><Trash2 size={16}/> {t("Move to Trash")}</button>
      </>}
    </Popover>;
  }

  if (!files) return <main className="message" role={error ? "alert" : "status"}>{error || "Opening your workspace…"}</main>;
  if (page === "file") {
    const back = parents.length ? filePath(parents[parents.length - 1]) : "#/files";
    if (!selected || selected.kind === "folder") return <main className="message"><h1>{t("File unavailable")}</h1><a href="#/files">{t("Back to files")}</a></main>;
    if (selected.kind === "upload") return <UploadPreview key={selected.id} file={selected} back={back} />;
    if (isOffice(selected.kind)) return <Suspense fallback={<main className="message" role="status">{t("Loading editor…")}</main>}>
      {/* Remounting on a language change lets the editor load the SDK locale pack for that language. */}
      <Editor key={`${selected.id}:${locale}`} file={selected} kind={selected.kind} back={back}/>
    </Suspense>;
  }

  const home = route === "/";
  const searching = Boolean(query.trim());
  const heading = searching ? t("Search results") : product ? kinds[product].plural
    : selected?.name ?? sections.find((section) => section.path === route)?.name ?? "Workspace";
  const displayed = all.filter((file) => {
    if (trash) return Boolean(file.trashedAt) && !ancestry(all, file).some((parent) => parent.trashedAt)
      && (!searching || file.name.toLowerCase().includes(query.trim().toLowerCase()));
    if (isTrashed(all, file) || (product && file.kind !== product) || (filter !== "all" && file.kind !== filter)) return false;
    if (searching) return file.name.toLowerCase().includes(query.trim().toLowerCase());
    if (route === "/recent") return !!file.openedAt;
    if (route === "/starred") return !!file.starred;
    return !["files", "folder"].includes(page) || file.parentId === parentId;
  }).sort((left, right) => sort === "name" ? left.name.localeCompare(right.name)
    : sort === "oldest" ? left.modifiedAt - right.modifiedAt
      : page === "recent" ? (right.openedAt ?? 0) - (left.openedAt ?? 0)
        : trash ? (right.trashedAt ?? 0) - (left.trashedAt ?? 0)
          : page === "files" || page === "folder" ? Number(right.kind === "folder") - Number(left.kind === "folder") || right.modifiedAt - left.modifiedAt
            : right.modifiedAt - left.modifiedAt);
  const fileHeading = searching ? heading : home ? t("Your files") : product ? phrase(t, "Recent", kinds[product].plural) : selected ? t("Contents") : heading;
  const makeView = (next: "grid" | "list") => { setView(next); localStorage.setItem("open-workspace:view", next); };

  return <div className="workspace">
    <aside className={`sidebar ${navOpen ? "nav-open" : ""}`}>
      <a className="brand" href="#/"><span className="brand-mark"><LayoutGrid size={20}/></span><span>Open Workspace</span></a>
      <nav aria-label={t("Workspace")}>
        <span className="nav-label">{t("Workspace")}</span>
        {sections.map(({ path, name, icon: Icon }) => {
          const active = route === path || path === "/files" && page === "folder";
          return <a key={path} aria-current={active ? "page" : undefined} href={`#${path}`}><Icon size={17}/>{t(name)}</a>;
        })}
        <span className="nav-label product-label">{t("Editors")}</span>
        {officeKinds.map((kind) => {
          const Icon = kindIcons[kind];
          return <a key={kind} href={`#/${kind}`} aria-current={product === kind ? "page" : undefined}>
            <Icon size={17} className={`nav-${kind}`}/>{t(kinds[kind].plural)}
          </a>;
        })}
      </nav>
      <div className="sidebar-status"><HardDrive size={18}/><div><strong>{t("Local workspace")}</strong><span>{t("Saved on this device")}</span></div></div>
    </aside>
    <div className="shell">
      <header className="topbar">
        <button className="icon-button nav-toggle" aria-label={t("Toggle navigation")} aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><Menu size={21}/></button>
        <label className="search"><Search size={19}/><input ref={search} type="search" placeholder={t("Search files")} aria-label={t("Search files")} value={query} onChange={(event) => setQuery(event.target.value)}/><kbd aria-hidden>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd></label>
        <button type="button" className="icon-button language-toggle" aria-label={t("Language")} title={t("Language")}
          onClick={() => setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}>{locale === "zh-CN" ? "EN" : "中文"}</button>
        <Popover className="new-menu" label={t("Create or upload")} icon={<><Plus size={17}/> {t("New")}</>}>
          <button onClick={() => setAction({ type: "folder" })}><FolderClosed size={16}/> {t("New folder")}</button>
          <button onClick={() => fileInput.current?.click()}><Upload size={16}/> {t("Upload files")}</button>
          {officeKinds.map((kind) => { const Icon = kindIcons[kind]; return <button key={kind} onClick={() => void create(kind)}><Icon size={16}/> {phrase(t, "New", kinds[kind].label)}</button>; })}
        </Popover>
        <input ref={fileInput} type="file" multiple hidden aria-label={t("Upload files")} onChange={(event) => {
          const uploads = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (uploads.length) void perform(async () => {
            for (const blob of uploads) await createFile("upload", parentId, { name: blob.name, blob });
          }, uploads.length === 1 ? "File uploaded" : `${uploads.length} files uploaded`);
        }}/>
      </header>
      <main className="workspace-main">
        {home && !searching && <>
          <section className="welcome">
            <div><h1>{t("Your workspace")}</h1><p>{t("All your documents, spreadsheets, and presentations in one place.")}</p></div>
            <div className="welcome-art" aria-hidden><div className="welcome-tile tile-sheet"><Table2/></div><div className="welcome-tile tile-slide"><Presentation/></div><div className="welcome-tile tile-doc"><FileText/></div></div>
          </section>
          <section className="quick-start" aria-labelledby="quick-title">
            <h2 id="quick-title">{t("Quick start")}</h2>
            <div className="quick-grid">{officeKinds.map((kind) => <button key={kind} className={`quick-card quick-${kind}`} onClick={() => void create(kind)}>
              <KindIcon kind={kind} size={22}/><span><strong>{phrase(t, "New", kinds[kind].label)}</strong><small>{t(quickHints[kind])}</small></span><ArrowUpRight size={18}/>
            </button>)}</div>
          </section>
        </>}
        {!home && !searching && <div className="page-title">
          {page === "folder" && <div className="breadcrumbs"><a href="#/files">{t("My files")}</a>{parents.map((folder) => <span key={folder.id}><ChevronRight size={14}/><a href={filePath(folder)}>{folder.name}</a></span>)}</div>}
          <h1>{t(heading)}</h1>
        </div>}
        {product && !searching && <section className="templates" aria-labelledby="templates-title">
          <h2 id="templates-title">{t("Start from a template")}</h2>
          <div className="template-grid">
            <button className="template-card" onClick={() => void create(product)}><div className={`template-blank quick-${product}`}><Plus size={32}/></div><strong>{phrase(t, "Blank", kinds[product].label)}</strong><small>{t("Start from scratch")}</small></button>
            {templates.filter((template) => template.kind === product).map((template) => <button className="template-card" key={template.id} onClick={() => void create(product, template.id)}>
              <FileArt kind={product} title={template.name} templateId={template.id} />
              <strong>{template.name}</strong><small>{template.subtitle}</small>
            </button>)}
          </div>
        </section>}
        {error && <p className="error" role="alert">{error} <button className="icon-button" aria-label={t("Dismiss error")} onClick={() => setError("")}><X size={16}/></button></p>}
        <section className="file-section" aria-labelledby="files-title">
          <div className="section-head"><div>{(page !== "files" && !trash && route !== "/recent" && route !== "/starred" || selected || searching) && <h2 id="files-title">{fileHeading}</h2>}
            {(page === "files" || trash || route === "/recent" || route === "/starred") && !searching && <span id="files-title" className="file-count">{displayed.length} {displayed.length === 1 ? t("item") : t("items")}</span>}
          </div><div className="file-tools">
            <label className="sort"><span className="sr-only">{t("Sort files")}</span><select value={sort} onChange={(event) => setSort(event.target.value)}><option value="activity">{page === "recent" ? t("Last opened") : trash ? t("Recently trashed") : t("Last modified")}</option><option value="name">{t("Name A–Z")}</option><option value="oldest">{t("Oldest modified")}</option></select></label>
            <div className="view-toggle" aria-label={t("File layout")} role="group"><button aria-label={t("Grid view")} aria-pressed={view === "grid"} onClick={() => makeView("grid")}><Grid2X2 size={16}/></button><button aria-label={t("List view")} aria-pressed={view === "list"} onClick={() => makeView("list")}><List size={18}/></button></div>
          </div></div>
          {!trash && !product && <div className="filters" role="group" aria-label={t("Filter by file type")}>{(["all", ...officeKinds, "folder", "upload"] as const).map((kind) =>
            <button key={kind} aria-pressed={filter === kind} onClick={() => setFilter(kind)}>{kind === "all" ? t("All files") : t(kinds[kind].plural)}</button>)}</div>}
          {displayed.length === 0 && <div className="empty">
            {page === "folder" && !selected ? <><FolderClosed size={32}/><p>{t("Folder unavailable.")}</p><a href="#/files">{t("Back to files")}</a></> : <>
              {trash ? <Trash2 size={30}/> : <FolderClosed size={32}/>}
              <strong>{searching ? t("No matching files") : trash ? t("Trash is empty") : t("No files here yet")}</strong>
              {searching && <button className="secondary" onClick={() => setQuery("")}>{t("Clear search")}</button>}
              {!searching && product && <button className="secondary" onClick={() => void create(product)}>{phrase(t, "Create", kinds[product].label)}</button>}
            </>}
          </div>}
          {displayed.length > 0 && (view === "grid" ? <div className="file-grid">
            {displayed.map((file) => <article className="file-card" key={file.id}>
              {trash ? <FileArt kind={file.kind} templateId={file.templateId} title={file.name} preview={file.preview}/> : <a className="file-art-link" href={filePath(file)} aria-label={`Open ${file.name}`}><FileArt kind={file.kind} templateId={file.templateId} title={file.name} preview={file.preview}/></a>}
              <div className="file-caption"><KindIcon kind={file.kind}/>
                <div><strong title={file.name}>{trash ? file.name : <a href={filePath(file)}>{file.name}</a>}</strong><small>{t(kinds[file.kind].label)} <span>·</span> {formatDate(file.modifiedAt)}</small></div>
                {file.starred && <Star className="starred" size={15} aria-label={t("Starred")}/>}
                {fileMenu(file)}
              </div>
            </article>)}
          </div> : <div className="list-wrap"><table className="file-list"><thead><tr><th scope="col">{t("Name")}</th><th scope="col">{t("Type")}</th><th scope="col">{route === "/recent" ? t("Opened") : trash ? t("Trashed") : t("Modified")}</th><th scope="col"><span className="sr-only">{t("Actions")}</span></th></tr></thead><tbody>
            {displayed.map((file) => <tr key={file.id}><td><div className="list-name"><KindIcon kind={file.kind}/>{trash ? file.name : <a href={filePath(file)}>{file.name}</a>}{file.starred && <Star className="starred" size={14} aria-label={t("Starred")}/>}</div></td>
              <td>{t(kinds[file.kind].label)}</td><td>{formatDate((route === "/recent" ? file.openedAt : trash ? file.trashedAt : file.modifiedAt) ?? file.modifiedAt)}</td><td>{fileMenu(file)}</td></tr>)}
          </tbody></table></div>)}
        </section>
      </main>
    </div>
    {notice && <div className="toast" role="status"><Check size={17}/>{t(notice)}</div>}
    {action && <FileDialog action={action} files={all} onSubmit={saveAction} onClose={() => setAction(undefined)} />}
  </div>;
}
