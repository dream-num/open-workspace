import { ArrowDownToLine, ArrowLeft, ArrowUpRight, Check, ChevronRight, Clock3, Ellipsis, FileText, Folder, FolderClosed,
  FolderInput, Grid2X2, HardDrive, House, List, Menu, Pencil, Plus, Presentation, Search, Star, Table2, Trash2, Upload,
  X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { usePreference, writePreference } from "./home/preferences";
import { ProductHome } from "./home/ProductHome";
import { setLocale, useLocale, useT } from "./i18n";
import { ancestry, formatBytes, formatDate, isOffice, isTrashed, kinds, officeKinds,
  type Kind, type OfficeKind, type WorkspaceFile } from "./model";
import { download, errorText, FileDialog, filePath, KindIcon, kindIcons, phrase, Popover, ProductIcon, type Action } from "./shell";
import { createFile, deleteFile, listFiles, readContent, subscribe, updateFile } from "./storage";
import { templateById } from "./templates";

const Editor = lazy(() => import("./editors/editor"));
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

const getRoute = () => window.location.hash.slice(1) || "/";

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
  const view = usePreference("view") === "list" ? "list" : "grid";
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
  // The tab title names the product, and the open file before it, as the Google editors do.
  const titleProduct = product ?? (page === "file" && selected && isOffice(selected.kind) ? selected.kind : undefined);
  const tabTitle = titleProduct ? `${page === "file" ? `${selected?.name} - ` : ""}Open ${t(kinds[titleProduct].product)}` : "Open Workspace";
  useEffect(() => { document.title = tabTitle; }, [tabTitle]);

  async function perform(operation: () => Promise<unknown>, message?: string) {
    setError("");
    try { await operation(); if (message) setNotice(message); } catch (error) { setError(errorText(error)); }
  }

  function create(kind: OfficeKind) {
    return perform(async () => {
      const file = await createFile(kind, parentId, { name: t(kinds[kind].title) });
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

  // Each product has its own home page, laid out like the Google Docs, Sheets and Slides home screens.
  if (product) return <ProductHome key={product} kind={product} files={all}/>;

  const home = route === "/";
  const searching = Boolean(query.trim());
  const heading = searching ? t("Search results") : selected?.name ?? sections.find((section) => section.path === route)?.name ?? "Workspace";
  const displayed = all.filter((file) => {
    if (trash) return Boolean(file.trashedAt) && !ancestry(all, file).some((parent) => parent.trashedAt)
      && (!searching || file.name.toLowerCase().includes(query.trim().toLowerCase()));
    if (isTrashed(all, file) || (filter !== "all" && file.kind !== filter)) return false;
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
  const fileHeading = searching ? heading : home ? t("Your files") : selected ? t("Contents") : heading;
  const makeView = (next: "grid" | "list") => writePreference("view", next);

  return <div className="workspace">
    <aside className={`sidebar ${navOpen ? "nav-open" : ""}`}>
      <a className="brand" href="#/"><ProductIcon kind="drive" size={36}/><span>{t("Drive")}</span></a>
      <nav aria-label={t("Workspace")}>
        <span className="nav-label">{t("Workspace")}</span>
        {sections.map(({ path, name, icon: Icon }) => {
          const active = route === path || path === "/files" && page === "folder";
          return <a key={path} aria-current={active ? "page" : undefined} href={`#${path}`}><Icon size={17}/>{t(name)}</a>;
        })}
        <span className="nav-label product-label">{t("Editors")}</span>
        {officeKinds.map((kind) => {
          const Icon = kindIcons[kind];
          return <a key={kind} href={`#/${kind}`}><Icon size={17} className={`nav-${kind}`}/>{t(kinds[kind].product)}</a>;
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
        {error && <p className="error" role="alert">{error} <button className="icon-button" aria-label={t("Dismiss error")} onClick={() => setError("")}><X size={16}/></button></p>}
        <section className="file-section" aria-labelledby="files-title">
          <div className="section-head"><div>{(page !== "files" && !trash && route !== "/recent" && route !== "/starred" || selected || searching) && <h2 id="files-title">{fileHeading}</h2>}
            {(page === "files" || trash || route === "/recent" || route === "/starred") && !searching && <span id="files-title" className="file-count">{displayed.length} {displayed.length === 1 ? t("item") : t("items")}</span>}
          </div><div className="file-tools">
            <label className="sort"><span className="sr-only">{t("Sort files")}</span><select value={sort} onChange={(event) => setSort(event.target.value)}><option value="activity">{page === "recent" ? t("Last opened") : trash ? t("Recently trashed") : t("Last modified")}</option><option value="name">{t("Name A–Z")}</option><option value="oldest">{t("Oldest modified")}</option></select></label>
            <div className="view-toggle" aria-label={t("File layout")} role="group"><button aria-label={t("Grid view")} aria-pressed={view === "grid"} onClick={() => makeView("grid")}><Grid2X2 size={16}/></button><button aria-label={t("List view")} aria-pressed={view === "list"} onClick={() => makeView("list")}><List size={18}/></button></div>
          </div></div>
          {!trash && <div className="filters" role="group" aria-label={t("Filter by file type")}>{(["all", ...officeKinds, "folder", "upload"] as const).map((kind) =>
            <button key={kind} aria-pressed={filter === kind} onClick={() => setFilter(kind)}>{kind === "all" ? t("All files") : t(kinds[kind].plural)}</button>)}</div>}
          {displayed.length === 0 && <div className="empty">
            {page === "folder" && !selected ? <><FolderClosed size={32}/><p>{t("Folder unavailable.")}</p><a href="#/files">{t("Back to files")}</a></> : <>
              {trash ? <Trash2 size={30}/> : <FolderClosed size={32}/>}
              <strong>{searching ? t("No matching files") : trash ? t("Trash is empty") : t("No files here yet")}</strong>
              {searching && <button className="secondary" onClick={() => setQuery("")}>{t("Clear search")}</button>}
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
