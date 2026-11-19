import { ArrowDownAZ, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleCheck, CircleHelp,
  EllipsisVertical, ExternalLink, Folder, FolderClosed, FolderKanban, Grip, LayoutGrid, List, Menu, Plus, Search, Settings, Trash2, Type,
  X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { localeNames, locales, setLocale, useLocale, useT, type Locale } from "../i18n";
import { ancestry, formatActivity, isContainer, isTrashed, kinds, officeKinds, type OfficeKind, type WorkspaceFile } from "../model";
import { errorText, FileDialog, filePath, format, phrase, Popover, ProductIcon } from "../shell";
import { createFile, updateFile } from "../storage";
import { templates } from "../templates";
import { usePreference, writePreference } from "./preferences";
import { Thumbnail } from "./Thumbnail";

const owners = { anyone: "Owned by anyone", me: "Owned by me", others: "Not owned by me" } as const;
const sorts = {
  opened: "Last opened by me", modifiedByMe: "Last modified by me", modified: "Last modified", title: "Title",
} as const;
type Owner = keyof typeof owners;
type Sort = keyof typeof sorts;
const DAY = 86_400_000;

/** The sections of the list layout: activity grouped the way the Google home screens group it. */
function groupByDay(files: WorkspaceFile[], time: (file: WorkspaceFile) => number | undefined) {
  const today = new Date().setHours(0, 0, 0, 0);
  const sections = [
    { label: "Today", from: today }, { label: "Yesterday", from: today - DAY },
    { label: "Previous 7 days", from: today - 7 * DAY }, { label: "Previous 30 days", from: today - 30 * DAY },
    { label: "Earlier", from: -Infinity },
  ].map((section) => ({ ...section, files: [] as WorkspaceFile[] }));
  for (const file of files) sections.find((section) => (time(file) ?? -Infinity) >= section.from)?.files.push(file);
  return sections.filter((section) => section.files.length);
}

function Dialog({ title, className, onClose, children }: {
  title: string; className?: string; onClose: () => void; children: ReactNode;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={className} onCancel={onClose} aria-labelledby="ph-dialog-title">
    <div className="dialog-head"><h2 id="ph-dialog-title">{title}</h2>
      <button type="button" className="icon-button" onClick={onClose} aria-label={t("Close")}><X size={18}/></button></div>
    {children}
  </dialog>;
}

/** Browses the workspace folders for a file of one product, as the file picker of the Google home screens does. */
function FilePicker({ kind, files, onClose }: { kind: OfficeKind; files: WorkspaceFile[]; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [folderId, setFolderId] = useState<string | null>(null);
  const live = files.filter((file) => !isTrashed(files, file));
  const folder = live.find((file) => file.id === folderId && isContainer(file.kind));
  const path = folder ? [...ancestry(live, folder), folder] : [];
  const entries = live.filter((file) => file.parentId === (folder?.id ?? null) && (isContainer(file.kind) || file.kind === kind))
    .sort((left, right) => Number(isContainer(right.kind)) - Number(isContainer(left.kind)) || left.name.localeCompare(right.name));
  return <Dialog title={t("Open a file")} className="ph-picker" onClose={onClose}>
    <nav className="ph-picker-path" aria-label={t("Folder")}>
      <button type="button" onClick={() => setFolderId(null)}>{t("My files")}</button>
      {path.map((parent) => <Fragment key={parent.id}><ChevronRight size={16}/>
        <button type="button" onClick={() => setFolderId(parent.id)}>{parent.name}</button></Fragment>)}
    </nav>
    <div className="ph-picker-list">
      {entries.length === 0 && <p>{format(t, "No {0} in this folder", kinds[kind].plural)}</p>}
      {entries.map((entry) => isContainer(entry.kind)
        ? <button type="button" key={entry.id} onClick={() => setFolderId(entry.id)}>{entry.kind === "project" ? <FolderKanban size={20}/> : <FolderClosed size={20}/>}<span>{entry.name}</span><ChevronRight size={18}/></button>
        : <a key={entry.id} href={filePath(entry)}><ProductIcon kind={kind} size={20}/><span>{entry.name}</span><small>{formatActivity(entry.modifiedAt, locale)}</small></a>)}
    </div>
  </Dialog>;
}

/** The settings every page of the workspace shares, kept in this browser. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const templatesHidden = usePreference("templates") === "hidden";
  const convertUploads = usePreference("convert-uploads") === "on";
  return <Dialog title={t("Settings")} className="ph-settings" onClose={onClose}>
    <label>{t("Language")}<select value={locale} onChange={(event) => setLocale(event.target.value as Locale)}>
      {locales.map((entry) => <option key={entry} value={entry}>{localeNames[entry]}</option>)}
    </select></label>
    <label className="ph-check"><input type="checkbox" checked={!templatesHidden}
      onChange={(event) => writePreference("templates", event.target.checked ? null : "hidden")}/>
      <span>{t("Display recent templates on home screens")}</span></label>
    <label className="ph-check"><input type="checkbox" checked={convertUploads}
      onChange={(event) => writePreference("convert-uploads", event.target.checked ? "on" : null)}/>
      <span>{t("Convert uploads")}<small>{t("Word, Excel and PowerPoint files become editor files when they are uploaded. Otherwise they are kept as they are and can be opened with an editor later.")}</small></span></label>
    <label className="ph-check"><input type="checkbox" checked disabled readOnly/>
      <span>{t("Offline")}<small>{t("Files in this workspace are stored on this device and open without a connection.")}</small></span></label>
    <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>{t("OK")}</button></div>
  </Dialog>;
}

function HelpDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const shortcut = /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K";
  return <Dialog title={t("Help & Feedback")} className="ph-help" onClose={onClose}>
    <dl>
      <dt>{t("Search")}</dt><dd>{t("Press / or {0} to search the files on this page.").replace("{0}", shortcut)}</dd>
      <dt>{t("Where files are saved")}</dt><dd>{t("Files in this workspace are stored on this device and open without a connection.")}</dd>
      <dt>{t("Editor documentation")}</dt><dd><a href="https://docs.univer.ai" target="_blank" rel="noreferrer">docs.univer.ai <ExternalLink size={14}/></a></dd>
    </dl>
    <div className="dialog-actions"><button type="button" className="primary" onClick={onClose}>{t("OK")}</button></div>
  </Dialog>;
}

/** The home page of one product: a place to start a file from a template and to return to recent files. */
export function ProductHome({ kind, files }: { kind: OfficeKind; files: WorkspaceFile[] }) {
  const t = useT();
  const locale = useLocale();
  const { product, label, plural } = kinds[kind];
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState<Owner>("anyone");
  const [drawer, setDrawer] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [dialog, setDialog] = useState<"picker" | "settings" | "help">();
  const [renaming, setRenaming] = useState<WorkspaceFile>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const drawerPanel = useRef<HTMLElement>(null);
  const view = usePreference("view") === "list" ? "list" : "grid";
  const storedSort = usePreference("home-sort");
  const sort: Sort = storedSort && storedSort in sorts ? storedSort as Sort : "opened";
  const templatesHidden = usePreference("templates") === "hidden";

  useEffect(() => {
    function keys(event: KeyboardEvent) {
      const typing = (event.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]");
      if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        search.current?.focus();
      } else if (event.key === "Escape") setDrawer(false);
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);
  useEffect(() => { if (drawer) drawerPanel.current?.querySelector<HTMLElement>("a:not(.ph-drawer-head)")?.focus(); }, [drawer]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3300);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function perform(operation: () => Promise<unknown>, message?: string) {
    setError("");
    try { await operation(); if (message) setNotice(message); } catch (error) { setError(errorText(error)); }
  }
  function create(templateId?: string) {
    const template = templates.find((entry) => entry.id === templateId);
    return perform(async () => {
      const file = await createFile(kind, null, { templateId, name: t(template ? template.name : kinds[kind].title) });
      window.location.hash = filePath(file);
    });
  }

  const searching = Boolean(query.trim());
  const byOpening = sort === "opened" || sort === "title";
  const activity = (file: WorkspaceFile) => byOpening ? file.openedAt : file.modifiedAt;
  // Every file of a local workspace belongs to the person using it; other owners arrive with the server.
  const shown = owner === "others" ? [] : files.filter((file) => file.kind === kind && !isTrashed(files, file)
    && (!searching || file.name.toLowerCase().includes(query.trim().toLowerCase())))
    .sort((left, right) => sort === "title" ? left.name.localeCompare(right.name)
      : (activity(right) ?? 0) - (activity(left) ?? 0) || right.modifiedAt - left.modifiedAt);
  const activityText = (file: WorkspaceFile) => {
    const time = activity(file);
    return time ? formatActivity(time, locale) : "—";
  };
  const productTemplates = templates.filter((template) => template.kind === kind);
  const homeLabel = format(t, "{0} home", product, true);

  const fileMenu = (file: WorkspaceFile) => <Popover className="ph-menu ph-file-menu" label={`Actions for ${file.name}`} icon={<EllipsisVertical size={20}/>}>
    <button type="button" onClick={() => setRenaming(file)}><Type size={20}/>{t("Rename")}</button>
    <button type="button" onClick={() => void perform(() => updateFile(file.id, { trashedAt: Date.now() }), "Moved to Trash")}><Trash2 size={20}/>{t("Remove")}</button>
    <a href={filePath(file)} target="_blank" rel="noreferrer"><ExternalLink size={20}/>{t("Open in new tab")}</a>
    <button type="button" disabled title={t("Files in this workspace are stored on this device and open without a connection.")}>
      <CircleCheck size={20}/>{t("Available offline")}<span className="ph-switch" aria-hidden/></button>
  </Popover>;

  return <div className={`ph ph-${kind}`}>
    <header className="ph-bar">
      <div className="ph-bar-start">
        <button type="button" className="ph-icon-button ph-menu-button" aria-label={t("Main menu")} title={t("Main menu")}
          aria-expanded={drawer} onClick={() => setDrawer(true)}><Menu size={24}/></button>
        <a className="ph-logo" href={`#/${kind}`} title={homeLabel}><ProductIcon kind={kind} size={40}/><span>{t(product)}</span></a>
      </div>
      <form className="ph-search" role="search" onSubmit={(event) => event.preventDefault()}>
        <button type="submit" aria-label={t("Search")} title={t("Search")}><Search size={22}/></button>
        <input ref={search} type="search" placeholder={t("Search")} aria-label={t("Search")} value={query}
          onChange={(event) => setQuery(event.target.value)}/>
        {query && <button type="button" aria-label={t("Clear search")} title={t("Clear search")}
          onClick={() => { setQuery(""); search.current?.focus(); }}><X size={22}/></button>}
      </form>
      <div className="ph-bar-end">
        <button type="button" className="ph-language" aria-label={t("Language")} title={t("Language")}
          onClick={() => setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}>{locale === "zh-CN" ? "EN" : "中文"}</button>
        <Popover className="ph-apps" label={t("Apps")} icon={<Grip size={24}/>}>
          <a href="#/"><ProductIcon kind="drive" size={40}/><span>{t("Drive")}</span></a>
          {officeKinds.map((entry) => <a key={entry} href={`#/${entry}`} aria-current={entry === kind ? "page" : undefined}>
            <ProductIcon kind={entry} size={40}/><span>{t(kinds[entry].product)}</span></a>)}
        </Popover>
      </div>
    </header>

    {drawer && <div className="ph-scrim" onClick={() => setDrawer(false)}/>}
    <nav ref={drawerPanel} className={`ph-drawer ${drawer ? "open" : ""}`} aria-label={t("Main menu")} onClick={(event) => {
      if ((event.target as HTMLElement).closest("a, button")) setDrawer(false);
    }}>
      <a className="ph-drawer-head" href={`#/${kind}`} title={homeLabel}><strong>Open</strong><span>{t(product)}</span></a>
      <hr/>
      {officeKinds.map((entry) => <a key={entry} href={`#/${entry}`} aria-current={entry === kind ? "page" : undefined}>
        <ProductIcon kind={entry} size={24}/><span>{t(kinds[entry].product)}</span></a>)}
      <hr/>
      <button type="button" onClick={() => setDialog("settings")}><Settings size={22}/><span>{t("Settings")}</span></button>
      <button type="button" onClick={() => setDialog("help")}><CircleHelp size={22}/><span>{t("Help & Feedback")}</span></button>
      <hr/>
      <a href="#/"><ProductIcon kind="drive" size={24}/><span>{t("Drive")}</span></a>
      <hr/>
      <p className="ph-drawer-foot">{t("Local workspace")} · {t("Saved on this device")}</p>
    </nav>

    <main>
      {!templatesHidden && !searching && <section className="ph-templates" aria-labelledby="ph-templates-title">
        <div className="ph-templates-inner">
          <div className="ph-templates-head">
            <h2 id="ph-templates-title">{format(t, "Start a new {0}", label)}</h2>
            {productTemplates.length > 0 && <><button type="button" className="ph-gallery-button" aria-expanded={gallery}
              onClick={() => setGallery(!gallery)}>{t("Template gallery")}{gallery ? <ChevronsDownUp size={18}/> : <ChevronsUpDown size={18}/>}</button>
              <span className="ph-separator" aria-hidden/></>}
            <Popover className="ph-menu" label={t("More options")} icon={<EllipsisVertical size={20}/>}>
              <button type="button" onClick={() => writePreference("templates", "hidden")}>{t("Hide all templates")}</button>
            </Popover>
          </div>
          <div className={`ph-template-row ${gallery ? "expanded" : ""}`}>
            <button type="button" className="ph-template" onClick={() => void create()}>
              <span className="ph-template-preview ph-template-blank"><svg viewBox="0 0 72 72" aria-hidden><path d="M31 12h10v19h19v10H41v19H31V41H12V31h19z"/></svg></span>
              <span className="ph-template-caption"><strong>{phrase(t, "Blank", label)}</strong></span>
            </button>
            {productTemplates.map((template) => <button type="button" className="ph-template" key={template.id} onClick={() => void create(template.id)}>
              <span className="ph-template-preview"><Thumbnail kind={kind} templateId={template.id}/></span>
              <span className="ph-template-caption"><strong>{t(template.name)}</strong><small>{t(template.subtitle)}</small></span>
            </button>)}
          </div>
        </div>
      </section>}

      <section className="ph-recent" aria-labelledby="ph-recent-title">
        <div className={`ph-recent-head ${view}`}><div className="ph-width">
          <h2 id="ph-recent-title">{searching ? t("Search results") : format(t, "Recent {0}", plural)}</h2>
          <div className="ph-owner">
            <Popover className="ph-menu ph-select" label={t(owners[owner])} icon={<>{t(owners[owner])}<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M7 10l5 5 5-5z"/></svg></>}>
              {(Object.keys(owners) as Owner[]).map((entry) => <button type="button" key={entry} role="menuitemradio" aria-checked={owner === entry}
                onClick={() => setOwner(entry)}>{owner === entry ? <Check size={18}/> : <i/>}{t(owners[entry])}</button>)}
            </Popover>
          </div>
          {view === "list" && <span className="ph-sort-label">{t(sorts[sort])}</span>}
          <div className="ph-recent-tools">
            <button type="button" className="ph-icon-button" aria-label={t(view === "grid" ? "List view" : "Grid view")}
              title={t(view === "grid" ? "List view" : "Grid view")} onClick={() => writePreference("view", view === "grid" ? "list" : "grid")}>
              {view === "grid" ? <List size={24}/> : <LayoutGrid size={22}/>}</button>
            <Popover className="ph-menu" label={t("Sort options")} icon={<ArrowDownAZ size={24}/>}>
              {(Object.keys(sorts) as Sort[]).map((entry) => <button type="button" key={entry} role="menuitemradio" aria-checked={sort === entry}
                onClick={() => writePreference("home-sort", entry)}>{sort === entry ? <Check size={18}/> : <i/>}{t(sorts[entry])}</button>)}
            </Popover>
            <button type="button" className="ph-icon-button" aria-label={t("Open file picker")} title={t("Open file picker")}
              onClick={() => setDialog("picker")}><Folder size={22}/></button>
          </div>
        </div></div>

        {error && <p className="ph-width error" role="alert">{error} <button type="button" className="icon-button" aria-label={t("Dismiss error")} onClick={() => setError("")}><X size={16}/></button></p>}
        {shown.length === 0 && <div className="ph-empty">
          <strong>{searching ? format(t, "No matching {0}", plural) : format(t, "No {0} yet", plural)}</strong>
          <p>{searching ? "" : owner === "others" ? t("Files owned by other people appear here once the workspace is connected to a server.")
            : t("Select a blank file or choose a template above to get started.")}</p>
          {searching && <button type="button" className="secondary" onClick={() => setQuery("")}>{t("Clear search")}</button>}
        </div>}
        {shown.length > 0 && view === "grid" && <div className="ph-width ph-grid">
          {shown.map((file) => <article className="ph-card" key={file.id}>
            <a className="ph-card-thumb" href={filePath(file)} aria-label={`Open ${file.name}`}>
              <Thumbnail kind={kind} templateId={file.templateId} preview={file.preview}/></a>
            <div className="ph-card-meta">
              <a className="ph-card-title" href={filePath(file)} title={file.name} tabIndex={-1}>{file.name}</a>
              <div className="ph-card-row"><ProductIcon kind={kind} size={20}/>
                <span>{t(byOpening ? "Opened" : "Modified")} <time>{activityText(file)}</time></span></div>
              {fileMenu(file)}
            </div>
          </article>)}
        </div>}
        {shown.length > 0 && view === "list" && <div className="ph-width ph-list">
          {(sort === "title" ? [{ label: "", files: shown }] : groupByDay(shown, activity)).map((section) => <Fragment key={section.label}>
            {section.label && <h3>{t(section.label)}</h3>}
            {section.files.map((file) => <div className="ph-list-row" key={file.id}>
              <a href={filePath(file)} aria-label={`Open ${file.name}`}><ProductIcon kind={kind} size={20}/><span>{file.name}</span></a>
              <span className="ph-list-owner">{t("me")}</span>
              <time>{activityText(file)}</time>
              <span className="ph-list-more">{fileMenu(file)}</span>
            </div>)}
          </Fragment>)}
        </div>}
      </section>
    </main>

    {templatesHidden && !searching && <button type="button" className="ph-fab" aria-label={format(t, "Create new {0}", label)}
      title={format(t, "Create new {0}", label)} onClick={() => void create()}><Plus size={30}/></button>}
    {notice && <div className="toast" role="status"><Check size={17}/>{t(notice)}</div>}
    {renaming && <FileDialog action={{ type: "name", file: renaming }} files={files} onClose={() => setRenaming(undefined)}
      onSubmit={async (value) => { await updateFile(renaming.id, { name: value }); setNotice("Name saved"); }}/>}
    {dialog === "picker" && <FilePicker kind={kind} files={files} onClose={() => setDialog(undefined)}/>}
    {dialog === "settings" && <SettingsDialog onClose={() => setDialog(undefined)}/>}
    {dialog === "help" && <HelpDialog onClose={() => setDialog(undefined)}/>}
  </div>;
}
