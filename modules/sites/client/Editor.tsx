import { attribute } from "./html";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CELL_ADDRESS, isPage, siteEventTypes, type SiteNavigationItem } from "@open-workspace/sites-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import type { FileViewProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { capabilityCatalog, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { appPath, errorText, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { updateFile } from "@open-workspace/client-core/storage";
import {
  ChevronDown, CloudCheck, Eye, FactCheck, FileCode, History, Image, Link, MousePointer2, Plus, Settings,
  Table, Trash2, UserPlus, EllipsisVertical, ArrowLeft, X, Video,
} from "@open-workspace/client-core/ui/icons";
import { appById, returnLabel } from "@open-workspace/client-core/apps";
import { closePanel, ensurePanelOpen, useOpenPanel, usePanelApps } from "@open-workspace/client-core/panels";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { focusSecretaryComposer, capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { BindingDialog, BindingsPanel } from "./Bindings";
import { getProject, readFile, readPart, updateDraft, type Project } from "./api";
import { DriveMediaDialog, EmbedDialog, NewPageDialog, PublishDialog, SettingsDialog, ShareSiteDialog } from "./Dialogs";
import { HistoryPanel, ProposalsPanel } from "./History";
import { Button } from "@open-workspace/client-core/ui/Button";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { SiteFrame } from "./SiteFrame";
import "./sites.css";

/*
 * The editor keeps page controls beside the draft and uses the shared assistant panel for local edits. Every change is
 * saved at once as the draft's next version through sites.draft.update, the capability programs use, based on the
 * version this page read; when someone else changed the draft first, it says so and reads it again.
 */

interface SourceDraft {
  path: string;
  content: string;
  version: number;
  media: { path: string; driveFile: string }[];
}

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

export default function SiteEditor({ file, files, returnTo }: FileViewProps) {
  const t = useT();
  const site = file.id;
  const [project, setProject] = useState<Project>();
  const [failure, setFailure] = useState("");
  const [status, setStatus] = useState<Status>("saved");
  const [page, setPage] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("page") || "index.html");
  const [dialog, setDialog] = useState<Dialog>();
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>();
  const source = sourceDraft?.path === page ? sourceDraft : undefined;
  const [name, setName] = useState(file.name);
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  const version = useRef(0);
  const [picking, setPicking] = useState(false);
  const [selection, setSelection] = useState<{ path: string; start: number; version: number; label: string }>();
  const session = useSession();
  const organization = session?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const assistantInstalled = usePanelApps().some(app => app.id === "copilot");
  const openPanel = useOpenPanel();
  const [availabilityVersion, refreshAvailability] = useState(0);
  useLiveEvents(assistantInstalled ? ["models.use.*", "models.connection.*"] : [],
    () => refreshAvailability(value => value + 1), () => refreshAvailability(value => value + 1));
  const [ready, setReady] = useState<boolean>();
  useEffect(() => {
    if (!assistantInstalled) { setReady(false); return; }
    let active = true;
    const refresh = () => void capabilityCatalog().then(entries => {
      if (active) setReady(entries.some(({ id: capability, availability }) => capability === "copilot.run.start" && availability.state === "ready"));
    }, () => { if (active) setReady(false); });
    refresh();
    return () => { active = false; };
  }, [assistantInstalled, organization, session?.principal?.user.id, availabilityVersion]);
  const assistantReady = Boolean(assistantInstalled && ready);
  const showingAssistant = assistantReady && openPanel === "copilot";
  const scope = sessionScope(session);
  const preference = scope ? `sites.copilot.closed:${scope}` : undefined;
  const offered = useRef<{ key: string; visible: boolean } | undefined>(undefined);
  useEffect(() => {
    if (ready === undefined || !preference) return;
    if (!assistantReady) {
      offered.current = undefined;
      if (openPanel === "copilot") closePanel();
      return;
    }
    const visible = openPanel === "copilot";
    if (offered.current?.key !== preference) {
      offered.current = { key: preference, visible };
      let closed = false;
      try { closed = sessionStorage.getItem(preference) === "true"; } catch { /* Storage can be unavailable. */ }
      if (!openPanel && !closed) ensurePanelOpen("copilot");
    } else if (offered.current.visible !== visible) {
      offered.current.visible = visible;
      try {
        if (visible) sessionStorage.removeItem(preference);
        else sessionStorage.setItem(preference, "true");
      } catch { /* The open panel still works for this visit. */ }
    }
  }, [assistantReady, ready, preference, openPanel]);

  const pendingPick = useRef(0);
  const pickButton = useRef<HTMLElement>(null);
  const resetPick = useCallback(() => {
    pendingPick.current++;
    setSelection(undefined);
  }, []);
  useEffect(() => {
    setPicking(false);
    resetPick();
    return () => { pendingPick.current++; };
  }, [site, page, project?.version, project?.access.canEdit, showingAssistant, resetPick]);


  useEffect(() => {
    if (!picking) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      setPicking(false);
      resetPick();
      pickButton.current?.focus();
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [picking, resetPick]);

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
    if (!showingAssistant || !project?.access.canEdit || !selection || selection.version !== draftVersion || (selection.path !== page && !selection.path.endsWith("/" + page))) return;
    const resource = { workspace: organization, type: FILE_RESOURCE, id: site };
    const input = { site, path: selection.path, version: selection.version, start: selection.start };
    return provideSurface(() => ({
      moduleId: "sites", surfaceId: `site:${site}`, providerId: providerId("sites", "part"),
      resources: [resource], revision: String(selection.version), viewState: { ...input, label: selection.label },
      contentRefs: [{ resource, ...capability("sites.part.read", input, "the selected HTML element") }],
    }), "focus");
  }, [showingAssistant, project?.access.canEdit, selection, page, draftVersion, organization, site]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const pages = useMemo(() => project?.files.filter((entry) => isPage(entry.path)).map((entry) => entry.path) ?? [], [project]);
  useEffect(() => { if (pages.length && !pages.includes(page)) setPage(pages.includes("index.html") ? "index.html" : pages[0]); }, [pages, page]);

  /** Saves a change as the draft's next version, based on the version this page read. */
  async function save(change: object, baseVersion = version.current) {
    setStatus("saving");
    try {
      const made = await updateDraft({ site, baseVersion, ...change });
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
  async function insertBinding(piece: string) {
    const current = await readFile(site, page).catch(() => undefined);
    if (!current) return;
    await save({ put: [{ path: page, content: inserted(current.content, piece) }] }, current.version);
  }
  async function pick(part?: { path: string; start: number }) {
    resetPick();
    if (!part) { setPicking(false); pickButton.current?.focus(); return; }
    if (!project?.access.canEdit) return;
    const pending = pendingPick.current;
    try {
      const { parts: [source] } = await readPart(site, project.version, part.path, part.start);
      if (!source || pending !== pendingPick.current) return;
      const fragment = document.createElement("template");
      fragment.innerHTML = source.html;
      const element = fragment.content.firstElementChild;
      const cell = element?.matches("[data-univer-cell-text], [data-univer-cell-model]") ? source.binding?.split(":").at(-1) : undefined;
      const text = element?.getAttribute("aria-label") || element?.getAttribute("alt") || element?.getAttribute("placeholder")
        || fragment.content.textContent?.trim().replace(/\s+/g, " ").slice(0, 72);
      const label = cell && CELL_ADDRESS.test(cell) ? t("sites.part.cell", { cell })
        : text || t("sites.part.element", { tag: source.tag });
      setSelection({ ...part, version: project.version, label });
      setPicking(false);
      focusSecretaryComposer();
    } catch (error) { if (pending === pendingPick.current) setNotice(errorText(error)); }
  }

  function openPage(path: string) {
    setPage(path);
    setSourceDraft(undefined);
    const [route, query] = location.hash.split("?");
    const params = new URLSearchParams(query);
    if (path === "index.html") params.delete("page");
    else params.set("page", path);
    history.replaceState(history.state, "", params.size ? `${route}?${params}` : route);
  }
  async function openSource() {
    setPicking(false);
    resetPick();
    const current = await readFile(site, page).catch((error: unknown) => { setNotice(errorText(error)); return undefined; });
    if (current) setSourceDraft({ path: page, content: current.content, version: current.version, media: [] });
  }
  const navigation = project?.navigation ?? [];
  const multiplePages = pages.length > 1;
  const canDeletePage = page !== "index.html" && pages.includes(page);
  const inNavigation = (path: string) => navigation.some((item) => "page" in item.target && item.target.page === path);
  const setNavigation = (items: SiteNavigationItem[]) => save({ settings: { navigation: items } });
  const pageTitle = (path: string) => navigation.find(item => "page" in item.target && item.target.page === path)?.label
    || (path === "index.html" ? t("sites.homeLabel") : path);

  const statusText = status === "saving" ? t("sites.saving") : status === "conflict" ? t("sites.changedElsewhere")
    : status === "failed" ? t("sites.notSaved") : t("sites.savedInDrafts");
  function copyPublishedLink() {
    if (!project?.publishedUrl) return;
    const url = new URL(project.publishedUrl, location.href).toString();
    void navigator.clipboard?.writeText(url).then(() => setNotice(t("sites.linkCopied")), error => setNotice(errorText(error)));
  }
  const access = project?.access;
  if (failure && !project) return <main className="message" role="alert"><h1>{t("sites.cannotOpen")}</h1><p>{failure}</p><a href={appPath(appById("sites")!)}>{t("sites.backToSites")}</a></main>;
  if (!project) return <main className="message" role="status">{t("sites.opening")}</main>;

  return <PageSurface mode="file" app={appById("sites")} title={name} chrome={{ bar: false }}>
  <div className="ss-editor">
    <header className="ss-bar">
      <a className="ss-logo" href={returnTo ? `#${returnTo.route}` : "#/sites"} title={t(returnTo ? returnLabel(returnTo) : "sites.sitesHome")} aria-label={returnTo ? t("workspace.returnFromProduct", { product: t("sites.sitesHome") }) : t("sites.sitesHome")}><ProductIcon kind="sites" size={40}/></a>
      <input className="ss-name" value={name} aria-label={t("sites.siteName")} disabled={!access?.canEdit} onChange={(event) => setName(event.target.value)}
        onBlur={() => { if (name.trim() && name !== file.name) void updateFile(site, { name: name.trim() }).catch((error: unknown) => setNotice(errorText(error))); }}
        onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }}/>
      <span className="ss-status" role="status">{status === "saved" && <CloudCheck size={18}/>}{statusText}</span>
      <span className="ss-bar-gap"/>
      {returnTo && <Button icon={ArrowLeft} href={`#${returnTo.route}`}>{t(returnLabel(returnTo))}</Button>}
      {assistantReady && <button type="button" className="ss-icon" aria-label={t("sites.assistant")} title={t("sites.assistant")} aria-pressed={showingAssistant}
        onClick={() => showingAssistant ? closePanel() : ensurePanelOpen("copilot")}><AgentEntryMark size={24}/></button>}
      <a className="ss-icon" href={`#/sites/preview/${site}/${project.version}`} aria-label={t("sites.preview")} title={t("sites.preview")}
        aria-disabled={project.version < 1}><Eye size={24}/></a>
      <button type="button" className="ss-icon ss-desktop-action" aria-label={t("sites.copyPublishedLink")} title={project.publishedUrl ? t("sites.copyPublishedLink") : t("sites.notPublishedYet")}
        disabled={!project.publishedUrl} onClick={copyPublishedLink}><Link size={24}/></button>
      <button type="button" className="ss-icon ss-desktop-action" aria-label={t("sites.share")} title={t("sites.share")} onClick={() => setDialog("share")}><UserPlus size={24}/></button>
      <button type="button" className="ss-icon ss-desktop-action" aria-label={t("sites.settings")} title={t("sites.settings")} disabled={!access?.canEdit} onClick={() => setDialog("settings")}><Settings size={24}/></button>
      <Popover className="ss-more" label={t("sites.moreActions")} icon={<EllipsisVertical size={24}/>}>
        <button type="button" className="ss-mobile-action" onClick={() => setDialog("share")}><UserPlus size={20}/>{t("sites.share")}</button>
        <button type="button" className="ss-mobile-action" disabled={!access?.canEdit} onClick={() => setDialog("settings")}><Settings size={20}/>{t("sites.settings")}</button>
        <button type="button" className="ss-mobile-action" disabled={!project.publishedUrl} onClick={copyPublishedLink}><Link size={20}/>{t("sites.copyPublishedLink")}</button>
        <button type="button" onClick={() => setDialog("history")}><History size={20}/>{t("sites.versionHistory")}</button>
        <button type="button" onClick={() => setDialog("proposals")}><FactCheck size={20}/>{t("sites.proposals")}</button>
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
            <SelectControl value={page} onChange={(event) => openPage(event.target.value)}>
              {pages.map((path) => <option key={path} value={path}>{pageTitle(path)}</option>)}
            </SelectControl>
          </label>
          {access?.canEdit && <>
            <Button variant="tonal" icon={Plus} onClick={() => setDialog("page")}>{t("sites.newPage")}</Button>
            {(multiplePages || canDeletePage) && <Popover className="ss-page-menu" label={t("sites.pageActions", { page: pageTitle(page) })} icon={<EllipsisVertical size={18}/>} align="start">
              {multiplePages && <button type="button" onClick={() => void setNavigation(inNavigation(page)
                ? navigation.filter(item => !("page" in item.target && item.target.page === page))
                : [...navigation, { label: pageTitle(page), target: { page } }])}>{t(inNavigation(page) ? "sites.hideFromNavigation" : "sites.showInNavigation")}</button>}
              {canDeletePage && <button type="button"
                onClick={() => void save({ remove: [page], settings: { navigation: navigation.filter(item => !("page" in item.target && item.target.page === page)) } })}>
                <Trash2 size={18}/>{t("sites.deletePage")}</button>}
            </Popover>}
          </>}
          {Boolean(project.pendingBindings) && <Button variant="outlined" icon={Table} onClick={() => setDialog("proposals")}>
            {t("sites.bound.pending", { count: project.pendingBindings! })}</Button>}
          {!project.linkedSheets && access?.canEdit && pages.length > 0 && <Button variant="outlined" icon={Table} onClick={() => setDialog("bind")}>{t("sites.bound.linkSheet")}</Button>}
          {Boolean(project.linkedSheets) && <Button variant="outlined" icon={Table} onClick={() => setDialog("bindings")}>
            {t("sites.bound.linked", { count: project.linkedSheets! })}</Button>}
          {access?.canEdit && pages.length > 0 && source === undefined && showingAssistant && <Button ref={pickButton} icon={MousePointer2} active={picking}
            onClick={() => { resetPick(); setPicking(!picking); }}>{t(picking ? "sites.part.cancel" : "sites.part.select")}</Button>}
          {showingAssistant && selection && <div className="ss-selection ss-part-chip">
            <span>{selection.label}</span>
            <button type="button" className="ss-clear" aria-label={t("sites.part.clear")} title={t("sites.part.clear")} onClick={resetPick}><X size={16}/></button>
          </div>}
          <Button icon={FileCode} active={source !== undefined} expanded={source !== undefined} disabled={!access?.canEdit || !pages.length}
            onClick={() => source !== undefined ? setSourceDraft(undefined) : void openSource()}>{t("sites.editHtml")}</Button>
        </div>
        {picking && <div className="ss-selection" role="status">{t("sites.part.hint")}</div>}
        {source !== undefined ? <div className="ss-source">
          <div className="ss-canvas-bar">
            <Button icon={Image} onClick={() => setDialog("image")}>{t("sites.insert.image")}</Button>
            <Button icon={Video} onClick={() => setDialog("driveVideo")}>{t("sites.insert.driveVideo")}</Button>
            <Button icon={FileCode} onClick={() => setDialog("embed")}>{t("sites.insert.embed")}</Button>
          </div>
          <textarea value={source.content} spellCheck={false} aria-label={t("sites.htmlOf", { page })} onChange={(event) => setSourceDraft({ ...source, content: event.target.value })}/>
          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={() => setSourceDraft(undefined)}>{t("sites.cancel")}</button>
            <button type="button" className="primary" onClick={() => void save({ put: [{ path: source.path, content: source.content }, ...source.media] }, source.version).then((done) => { if (done) setSourceDraft(undefined); })}>{t("sites.saveHtml")}</button>
          </div>
        </div> : project.version < 1 || !pages.length ? <div className="ss-frame-message"><p>{t("sites.emptyDraft")}</p></div>
          : <SiteFrame key={`${project.version}:${page}`} target={{ site, version: project.version, page }} title={t("sites.draftOf", { name: file.name })} className="ss-canvas-frame" reload={reload} onPick={picking ? pick : undefined}/>}
      </section>

    </div>

    {dialog === "share" && <ShareSiteDialog file={file} project={project} onClose={() => setDialog(undefined)} onChanged={() => void load()}/>}
    {dialog === "publish" && <PublishDialog project={project} onClose={() => setDialog(undefined)} onPublished={(url) => { setDialog(undefined); void load(); setNotice(t("sites.publishedAt", { url })); }} onUnpublished={() => { setDialog(undefined); void load(); setNotice(t("sites.unpublishedNotice")); }}/>}
    {source && (dialog === "image" || dialog === "driveVideo") && <DriveMediaDialog kind={dialog === "image" ? "image" : "video"} onClose={() => setDialog(undefined)} onSelect={(id, extension, label) => {
      setDialog(undefined);
      const existing = [...source.media, ...project.files].find(file => file.driveFile === id);
      const path = existing?.path ?? `assets/${crypto.randomUUID()}${extension}`;
      const relative = "../".repeat(page.split("/").length - 1) + path.split("/").map(encodeURIComponent).join("/");
      const element = dialog === "image" ? `<img ${attribute("src", relative)} ${attribute("alt", label)} style="max-width:100%">`
        : `<video controls playsinline preload="metadata" ${attribute("src", relative)} ${attribute("aria-label", label)} style="max-width:100%"></video>`;
      setSourceDraft({ ...source, content: inserted(source.content, `<p>${element}</p>`), media: existing ? source.media : [...source.media, { path, driveFile: id }] });
    }}/>}
    {source && dialog === "embed" && <EmbedDialog onClose={() => setDialog(undefined)} onInsert={(piece) => {
      setDialog(undefined);
      setSourceDraft({ ...source, content: inserted(source.content, piece) });
    }}/>}
    {dialog === "page" && <NewPageDialog taken={pages} onClose={() => setDialog(undefined)} onCreate={(path, title) => {
      setDialog(undefined);
      void save({ put: [{ path, content: newPage(title) }], settings: { navigation: [...navigation, { label: title, target: { page: path } }] } }).then((done) => { if (done) openPage(path); });
    }}/>}
    {dialog === "settings" && <SettingsDialog project={project} onClose={() => setDialog(undefined)} onProjectChanged={() => void load()} onSave={async (settings) => { if (await save({ settings })) setDialog(undefined); }}/>}
    {dialog === "history" && <HistoryPanel project={project} onClose={() => setDialog(undefined)} onChanged={() => { void load(); setReload((count) => count + 1); }}/>}
    {dialog === "proposals" && <ProposalsPanel project={project} files={files} onClose={() => setDialog(undefined)} onChanged={() => void load()}/>}
    {dialog === "bind" && <BindingDialog project={project} onClose={() => setDialog(undefined)} onBound={(piece, made) => {
      // The binding is the draft's next version; the page then declares its list and form, as one more.
      setDialog(undefined);
      version.current = made;
      void insertBinding(piece);
    }}/>}
    {dialog === "bindings" && <BindingsPanel project={project} page={page} files={files} onAdd={() => setDialog("bind")} onClose={() => setDialog(undefined)} onChanged={() => { void load(); setReload((count) => count + 1); }}/>}
  </div>
  </PageSurface>;
}
