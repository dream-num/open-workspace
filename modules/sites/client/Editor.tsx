import { attribute } from "./html";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isPage, siteEventTypes, siteThemes, type SiteNavigationItem, type SiteTheme } from "@open-workspace/sites-contracts";
import type { FileViewProps } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { appPath, errorText, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { updateFile } from "@open-workspace/client-core/storage";
import {
  ChevronDown, CloudCheck, Eye, FileCode, FileText, Globe, History, Image, Link, Plus, Redo2, SeparatorHorizontal, Settings, Sparkles,
  Table, Trash2, Type, Undo2, UserPlus, EllipsisVertical, House, Check, CalendarDays, Presentation, Video, ChartColumn,
} from "@open-workspace/client-core/ui/icons";
import { appById } from "@open-workspace/client-core/apps";
import { useSession } from "@open-workspace/client-core/account";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { BindingDialog, BindingsPanel } from "./Bindings";
import { getProject, readFile, updateDraft, type Project } from "./api";
import { DriveMediaDialog, EmbedDialog, NewPageDialog, PublishDialog, SettingsDialog, ShareSiteDialog } from "./Dialogs";
import { HistoryPanel, ProposalsPanel } from "./History";
import { SiteFrame } from "./SiteFrame";
import "./sites.css";

/*
 * The Sites editor, after Google Sites' (docs/ui/sites.md): the page on the left, and on the right the panel with
 * Insert, Pages and Themes; across the top the Site's name, where the draft is saved, Preview, the link, Share, the
 * settings and Publish. A Site's pages are HTML, written by an agent or by a person: the canvas shows the draft as
 * visitors will see it, in a frame from the Site's origin, and a page's HTML can be edited as text. Every change is
 * saved at once as the draft's next version through sites.draft.update, the capability programs use, based on the
 * version this page read; when someone else changed the draft first, it says so and reads it again.
 */

type Panel = "insert" | "pages" | "themes";
type Status = "saved" | "saving" | "conflict" | "failed";
type Dialog = "share" | "publish" | "embed" | "image" | "driveVideo" | "page" | "settings" | "history" | "proposals" | "bind" | "bindings" | undefined;

const escaped = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Puts a piece of HTML at the end of a page's main content, or of its body. */
export function inserted(html: string, piece: string) {
  for (const closing of [/<\/main>/i, /<\/body>/i]) {
    const found = closing.exec(html);
    if (found) return `${html.slice(0, found.index)}${piece}\n${html.slice(found.index)}`;
  }
  return `${html}\n${piece}\n`;
}

/** A new page's HTML, in the Site's own style. */
export const newPage = (title: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="workspace-navigation" content="managed">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaped(title)}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="banner"><h1>${escaped(title)}</h1></header>
<main>
</main>
</body>
</html>
`;

export default function SiteEditor({ file }: FileViewProps) {
  const t = useT();
  const site = file.id;
  const [project, setProject] = useState<Project>();
  const [failure, setFailure] = useState("");
  const [status, setStatus] = useState<Status>("saved");
  const [panel, setPanel] = useState<Panel>("insert");
  const [page, setPage] = useState("index.html");
  const [dialog, setDialog] = useState<Dialog>();
  const [source, setSource] = useState<string>();
  const [name, setName] = useState(file.name);
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const version = useRef(0);

  const load = useCallback(async () => {
    try {
      const found = await getProject(site);
      version.current = found.version;
      setProject(found);
      setFailure("");
      return found;
    } catch (error) {
      setFailure(errorText(error));
      return undefined;
    }
  }, [site]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => setName(file.name), [file.name]);
  // What an agent or another editor changes arrives over the live channel: the draft is read again.
  useLiveEvents([...siteEventTypes], (event) => {
    if ((event.data as { site?: string } | undefined)?.site === site) void load();
  }, () => void load());
  // What is open here, for a reader such as Copilot (COP-03): the Site, the draft's version and the page, and where to
  // read the page and the Site's bindings to sheets, each with the reader's own permission. Nothing of their content.
  const organization = useSession()?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const draftVersion = project?.version;
  useEffect(() => draftVersion === undefined ? undefined : provideSurface(() => ({
    moduleId: "sites", surfaceId: `site:${site}`, resources: [{ workspace: organization, type: FILE_RESOURCE, id: site }], providerId: providerId("sites", "editor"),
    viewState: { page, draftVersion }, revision: String(draftVersion),
    contentRefs: [
      { resource: { workspace: organization, type: FILE_RESOURCE, id: site }, ...capability("sites.file.read", { site, path: page }, "the HTML of the page being edited") },
      { resource: { workspace: organization, type: FILE_RESOURCE, id: site }, ...capability("sites.binding.list", { site }, "the Site's bindings to sheets") },
    ],
  }), "editor"), [site, page, draftVersion, organization]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const pages = useMemo(() => project?.files.filter((entry) => isPage(entry.path)).map((entry) => entry.path) ?? [], [project]);
  useEffect(() => { if (pages.length && !pages.includes(page)) setPage(pages.includes("index.html") ? "index.html" : pages[0]); }, [pages, page]);

  /** Saves a change as the draft's next version, based on the version this page read. */
  async function save(change: object) {
    setStatus("saving");
    try {
      const made = await updateDraft({ site, baseVersion: version.current, ...change });
      version.current = made.version;
      await load();
      setStatus("saved");
      return true;
    } catch (error) {
      if (error instanceof CapabilityRefusal && error.code === "conflict") {
        setStatus("conflict");
        await load();
      } else {
        setStatus("failed");
        setNotice(errorText(error));
      }
      return false;
    }
  }
  async function insert(piece: string, media?: { path: string; driveFile: string }) {
    const current = await readFile(site, page).catch(() => undefined);
    if (!current) return;
    await save({ put: [{ path: page, content: inserted(current.content, piece) }, ...(media ? [media] : [])] });
  }
  async function openSource() {
    const current = await readFile(site, page).catch((error: unknown) => { setNotice(errorText(error)); return undefined; });
    if (current) setSource(current.content);
  }
  const navigation = project?.navigation ?? [];
  const inNavigation = (path: string) => navigation.some((item) => "page" in item.target && item.target.page === path);
  const setNavigation = (items: SiteNavigationItem[]) => save({ settings: { navigation: items } });
  const chooseTheme = (theme: SiteTheme) => save({ settings: { theme: { name: theme.name } } });

  const statusText = status === "saving" ? t("sites.saving") : status === "conflict" ? t("sites.changedElsewhere")
    : status === "failed" ? t("sites.notSaved") : t("sites.savedInDrafts");
  const access = project?.access;
  const insertItems: { id: string; icon: typeof Type; piece?: string; open?: Dialog; unavailable?: string }[] = [
    { id: "text", icon: Type, piece: `<section><p>${escaped(t("sites.insert.textPlaceholder"))}</p></section>` },
    { id: "image", icon: Image, open: "image" },
    { id: "driveVideo", icon: Video, open: "driveVideo" },
    { id: "embed", icon: FileCode, open: "embed" },
    { id: "button", icon: Plus, piece: `<p><a class="button" href="index.html">${escaped(t("sites.insert.buttonLabel"))}</a></p>` },
    { id: "divider", icon: SeparatorHorizontal, piece: "<hr>" },
    { id: "sheets", icon: Table, open: "bind" },
    { id: "docs", icon: FileText, unavailable: "sites.insert.driveLater" },
    { id: "slides", icon: Presentation, unavailable: "sites.insert.driveLater" },
    { id: "calendar", icon: CalendarDays, unavailable: "sites.insert.driveLater" },
    { id: "charts", icon: ChartColumn, unavailable: "sites.insert.driveLater" },
    { id: "video", icon: Video, unavailable: "sites.insert.outsideLater" },
    { id: "map", icon: Globe, unavailable: "sites.insert.outsideLater" },
  ];

  if (failure && !project) return <main className="message" role="alert"><h1>{t("sites.cannotOpen")}</h1><p>{failure}</p><a href={appPath(appById("sites")!)}>{t("sites.backToSites")}</a></main>;
  if (!project) return <main className="message" role="status">{t("sites.opening")}</main>;

  return <div className="ss-editor">
    <header className="ss-bar">
      <a className="ss-logo" href="#/sites" title={t("sites.sitesHome")} aria-label={t("sites.sitesHome")}><ProductIcon kind="sites" size={40}/></a>
      <input className="ss-name" value={name} aria-label={t("sites.siteName")} disabled={!access?.canEdit} onChange={(event) => setName(event.target.value)}
        onBlur={() => { if (name.trim() && name !== file.name) void updateFile(site, { name: name.trim() }).catch((error: unknown) => setNotice(errorText(error))); }}
        onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }}/>
      <span className="ss-status" role="status">{status === "saved" && <CloudCheck size={18}/>}{statusText}</span>
      <span className="ss-bar-gap"/>
      {/* Every change is its own version of the draft; there is no undo yet, and version history brings an earlier one back. */}
      <button type="button" className="ss-icon" disabled aria-label={t("sites.undo")} title={t("sites.undoUnavailable")}><Undo2 size={24}/></button>
      <button type="button" className="ss-icon" disabled aria-label={t("sites.redo")} title={t("sites.undoUnavailable")}><Redo2 size={24}/></button>
      <a className="ss-icon" href={`#/sites/preview/${site}/${project.version}`} aria-label={t("sites.preview")} title={t("sites.preview")}
        aria-disabled={project.version < 1}><Eye size={24}/></a>
      <button type="button" className="ss-icon" aria-label={t("sites.copyPublishedLink")} title={project.publishedUrl ? t("sites.copyPublishedLink") : t("sites.notPublishedYet")}
        disabled={!project.publishedUrl} onClick={() => {
          const url = new URL(project.publishedUrl!, location.href).toString();
          void navigator.clipboard?.writeText(url).catch(() => undefined);
          setNotice(t("sites.linkCopied"));
        }}><Link size={24}/></button>
      <button type="button" className="ss-icon" aria-label={t("sites.share")} title={t("sites.share")} onClick={() => setDialog("share")}><UserPlus size={24}/></button>
      <button type="button" className="ss-icon" aria-label={t("sites.settings")} title={t("sites.settings")} disabled={!access?.canEdit} onClick={() => setDialog("settings")}><Settings size={24}/></button>
      <Popover className="ss-more" label={t("sites.moreActions")} icon={<EllipsisVertical size={24}/>}>
        <button type="button" onClick={() => setDialog("history")}><History size={20}/>{t("sites.versionHistory")}</button>
        <button type="button" onClick={() => setDialog("proposals")}><Sparkles size={20}/>{t("sites.proposals")}</button>
        <button type="button" onClick={() => setDialog("bindings")}><Table size={20}/>{t("sites.bound.manage")}</button>
      </Popover>
      <span className="ss-publish">
        <button type="button" className="ss-publish-main" disabled={!access?.canPublish || project.version < 1}
          title={access?.canPublish ? undefined : t("sites.cannotPublish")} onClick={() => setDialog("publish")}>{t("sites.publish")}</button>
        <Popover className="ss-publish-more" label={t("sites.publishOptions")} icon={<ChevronDown size={20}/>}>
          <button type="button" disabled={!access?.canPublish} onClick={() => setDialog("publish")}>{t("sites.publishSettings")}</button>
          <a href={project.published ? `#/sites/view/${project.address ?? site}` : undefined} aria-disabled={!project.published}>{t("sites.viewPublished")}</a>
        </Popover>
      </span>
    </header>
    {notice && <p className="ss-toast" role="status">{notice}</p>}

    <div className="ss-body">
      <section className="ss-canvas" aria-label={t("sites.page")}>
        <div className="ss-canvas-bar">
          <label className="ss-page-pick">{t("sites.pageLabel")}
            <select value={page} onChange={(event) => { setPage(event.target.value); setSource(undefined); }}>
              {pages.map((path) => <option key={path} value={path}>{path}</option>)}
            </select>
          </label>
          <button type="button" className={`ss-chip ${source !== undefined ? "on" : ""}`} aria-pressed={source !== undefined} disabled={!access?.canEdit || !pages.length}
            onClick={() => source !== undefined ? setSource(undefined) : void openSource()}><FileCode size={18} filled={source !== undefined}/>{t("sites.editHtml")}</button>
        </div>
        {source !== undefined ? <div className="ss-source">
          <textarea value={source} spellCheck={false} aria-label={t("sites.htmlOf", { page })} onChange={(event) => setSource(event.target.value)}/>
          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={() => setSource(undefined)}>{t("sites.cancel")}</button>
            <button type="button" className="primary" onClick={() => void save({ put: [{ path: page, content: source }] }).then((done) => { if (done) setSource(undefined); })}>{t("sites.saveHtml")}</button>
          </div>
        </div> : project.version < 1 || !pages.length ? <div className="ss-frame-message"><p>{t("sites.emptyDraft")}</p></div>
          : <SiteFrame key={`${project.version}:${page}`} target={{ site, version: project.version, page }} title={t("sites.draftOf", { name: file.name })} className="ss-canvas-frame" reload={reload}/>}
      </section>

      <aside className="ss-panel" aria-label={t("sites.panel")}>
        <div className="ss-tabs" role="tablist">
          {(["insert", "pages", "themes"] as Panel[]).map((tab) => <button key={tab} type="button" role="tab" aria-selected={panel === tab} onClick={() => setPanel(tab)}>{t(`sites.tab.${tab}`)}</button>)}
        </div>
        {panel === "insert" && <div className="ss-insert" role="tabpanel">
          {insertItems.map((item) => <button key={item.id} type="button" disabled={!access?.canEdit || Boolean(item.unavailable)}
            title={item.unavailable ? t(item.unavailable) : undefined}
            onClick={() => item.open ? setDialog(item.open) : item.piece && void insert(item.piece)}>
            <item.icon size={28}/><span>{t(`sites.insert.${item.id}`)}</span>
          </button>)}
        </div>}
        {panel === "pages" && <div className="ss-pages" role="tabpanel">
          <ul>
            {pages.map((path) => <li key={path} className={path === page ? "current" : undefined}>
              <button type="button" className="ss-page-open" onClick={() => { setPage(path); setSource(undefined); }}>
                {path === "index.html" ? <House size={20} filled={path === page}/> : <FileText size={20} filled={path === page}/>}<span>{path}</span>
                {inNavigation(path) && <small>{t("sites.inNavigation")}</small>}
              </button>
              <Popover className="ss-page-menu" label={t("sites.pageActions", { page: path })} icon={<EllipsisVertical size={20}/>}>
                <button type="button" disabled={!access?.canEdit} onClick={() => void setNavigation(inNavigation(path)
                  ? navigation.filter((item) => !("page" in item.target && item.target.page === path))
                  : [...navigation, { label: path === "index.html" ? t("sites.homeLabel") : path.replace(/\.html?$/, ""), target: { page: path } }])}>
                  {inNavigation(path) ? t("sites.hideFromNavigation") : t("sites.showInNavigation")}</button>
                <button type="button" disabled={!access?.canEdit || path === "index.html"} title={path === "index.html" ? t("sites.homeStays") : undefined}
                  onClick={() => void save({ remove: [path], ...(inNavigation(path) ? { settings: { navigation: navigation.filter((item) => !("page" in item.target && item.target.page === path)) } } : {}) })}>
                  <Trash2 size={18}/>{t("sites.deletePage")}</button>
              </Popover>
            </li>)}
          </ul>
          <button type="button" className="ss-add" disabled={!access?.canEdit} onClick={() => setDialog("page")}><Plus size={20}/>{t("sites.newPage")}</button>
        </div>}
        {panel === "themes" && <div className="ss-themes" role="tabpanel">
          {siteThemes.map((theme) => <button key={theme.name} type="button" disabled={!access?.canEdit} aria-pressed={project.theme.name === theme.name}
            onClick={() => void chooseTheme(theme)}>
            <span className="ss-swatch" style={{ background: theme.surface, color: theme.text, fontFamily: theme.font }}>
              <span style={{ background: theme.primary }}/>
              <em>{t(`sites.theme.${theme.name.toLowerCase()}`)}</em>
            </span>
            {project.theme.name === theme.name && <Check size={18}/>}
          </button>)}
          <label className="ss-color">{t("sites.themeColor")}
            <input type="color" value={project.theme.primary} disabled={!access?.canEdit}
              onChange={(event) => void save({ settings: { theme: { name: project.theme.name, primary: event.target.value } } })}/>
          </label>
        </div>}
      </aside>
    </div>

    {dialog === "share" && <ShareSiteDialog file={file} project={project} onClose={() => setDialog(undefined)} onChanged={() => void load()}/>}
    {dialog === "publish" && <PublishDialog project={project} onClose={() => setDialog(undefined)} onPublished={(url) => { setDialog(undefined); void load(); setNotice(t("sites.publishedAt", { url })); }} onUnpublished={() => { setDialog(undefined); void load(); setNotice(t("sites.unpublishedNotice")); }}/>}
    {(dialog === "image" || dialog === "driveVideo") && <DriveMediaDialog kind={dialog === "image" ? "image" : "video"} onClose={() => setDialog(undefined)} onSelect={(id, extension, label) => {
      setDialog(undefined);
      const path = project?.files.find((file) => file.driveFile === id)?.path ?? `assets/${crypto.randomUUID()}${extension}`;
      const relative = "../".repeat(page.split("/").length - 1) + path.split("/").map(encodeURIComponent).join("/");
      const element = dialog === "image" ? `<img ${attribute("src", relative)} ${attribute("alt", label)} style="max-width:100%">`
        : `<video controls playsinline preload="metadata" ${attribute("src", relative)} ${attribute("aria-label", label)} style="max-width:100%"></video>`;
      void insert(`<p>${element}</p>`, { path, driveFile: id });
    }}/>}
    {dialog === "embed" && <EmbedDialog onClose={() => setDialog(undefined)} onInsert={(piece) => { setDialog(undefined); void insert(piece); }}/>}
    {dialog === "page" && <NewPageDialog taken={pages} onClose={() => setDialog(undefined)} onCreate={(path, title) => {
      setDialog(undefined);
      void save({ put: [{ path, content: newPage(title) }], settings: { navigation: [...navigation, { label: title, target: { page: path } }] } }).then((done) => { if (done) setPage(path); });
    }}/>}
    {dialog === "settings" && <SettingsDialog project={project} onClose={() => setDialog(undefined)} onProjectChanged={() => void load()} onSave={async (settings) => { if (await save({ settings })) setDialog(undefined); }}/>}
    {dialog === "history" && <HistoryPanel project={project} onClose={() => setDialog(undefined)} onChanged={() => { void load(); setReload((count) => count + 1); }}/>}
    {dialog === "proposals" && <ProposalsPanel project={project} onClose={() => setDialog(undefined)} onChanged={() => void load()}/>}
    {dialog === "bind" && <BindingDialog project={project} onClose={() => setDialog(undefined)} onBound={(piece, made) => {
      // The binding is the draft's next version; the page then declares its list and form, as one more.
      setDialog(undefined);
      version.current = made;
      void insert(piece);
    }}/>}
    {dialog === "bindings" && <BindingsPanel project={project} onClose={() => setDialog(undefined)} onChanged={() => { void load(); setReload((count) => count + 1); }}/>}
  </div>;
}
