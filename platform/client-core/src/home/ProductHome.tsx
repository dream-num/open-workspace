import {
  ArrowDownAZ, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleCheck, CircleHelp, EllipsisVertical,
  ExternalLink, Folder, FolderClosed, FolderKanban, LayoutGrid, List, Menu, Plus, Search, Settings, Trash2, Type,
  X,
} from "../ui/icons";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { isOrgTemplateKind, type CreationPolicy, type OrgTemplateSummary } from "@open-workspace/core/document-management";
import { AccountMenu } from "../AccountMenu";
import { callCapability } from "../capabilities";
import { AppPanels } from "../panels";
import { appName, apps, describe, homeApp, templateText, type AppManifest, type AppPageProps } from "../apps";
import { nounParams, useLocale, useT } from "../i18n";
import { chooseInterfaceLocale, interfaceLocales } from "../localization";
import { Cover } from "../covers";
import { Miniature } from "../Miniature";
import { ancestry, formatActivity, isContainer, isTrashed, type Kind, type WorkspaceFile } from "../model";
import { appPath, AppsLauncher, errorText, FileDialog, filePath, Popover, ProductIcon, NewMark } from "../shell";
import { createFile, filesChanged, filesPlace, sharingHere, updateFile } from "../storage";
import { byName, nameFilter } from "../names";
import { composing, UserText } from "../text";
import { Dialog, HelpDialog, PhoneDrawer, SettingsDialog } from "./dialogs";
import { useFileLayout, usePreference, writePreference } from "./preferences";
import { homeFrame, shellBarFrame } from "../frames/own";
import { arrangeNavigation, NAVIGATION_SEPARATOR, type NavigationEntry } from "../navigation";

const owners = { anyone: "workspace.owner.anyone", me: "workspace.owner.me", others: "workspace.owner.others" } as const;
const sorts = {
  opened: "workspace.sort.opened", modifiedByMe: "workspace.sort.modifiedByMe", modified: "workspace.sort.modified", title: "workspace.sort.title",
} as const;
type Owner = keyof typeof owners;
type Sort = keyof typeof sorts;
const DAY = 86_400_000;

/** The sections of the list layout: activity grouped the way the Google home screens group it. */
function groupByDay(files: WorkspaceFile[], time: (file: WorkspaceFile) => number | undefined) {
  const today = new Date().setHours(0, 0, 0, 0);
  const sections = [
    { label: "workspace.section.today", from: today }, { label: "workspace.section.yesterday", from: today - DAY },
    { label: "workspace.section.week", from: today - 7 * DAY }, { label: "workspace.section.month", from: today - 30 * DAY },
    { label: "workspace.section.earlier", from: -Infinity },
  ].map((section) => ({ ...section, files: [] as WorkspaceFile[] }));
  for (const file of files) sections.find((section) => (time(file) ?? -Infinity) >= section.from)?.files.push(file);
  return sections.filter((section) => section.files.length);
}

/** Browses the workspace folders for a file of one product, as the file picker of the Google home screens does. */
function FilePicker({ kind, files, onClose }: { kind: Kind; files: WorkspaceFile[]; onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [folderId, setFolderId] = useState<string | null>(null);
  const live = files.filter((file) => !isTrashed(files, file));
  const folder = live.find((file) => file.id === folderId && isContainer(file.kind));
  const path = folder ? [...ancestry(live, folder), folder] : [];
  const entries = live.filter((file) => file.parentId === (folder?.id ?? null) && (isContainer(file.kind) || file.kind === kind))
    .sort((left, right) => Number(isContainer(right.kind)) - Number(isContainer(left.kind)) || byName(locale)(left, right));
  return <Dialog title={t("workspace.openAFile")} className="ph-picker" onClose={onClose}>
    <nav className="ph-picker-path" aria-label={t("workspace.folder")}>
      <button type="button" onClick={() => setFolderId(null)}>{t("workspace.myFiles")}</button>
      {path.map((parent) => <Fragment key={parent.id}><ChevronRight size={16} className="ow-mirror"/>
        <button type="button" onClick={() => setFolderId(parent.id)}><UserText>{parent.name}</UserText></button></Fragment>)}
    </nav>
    <div className="ph-picker-list">
      {entries.length === 0 && <p>{t("workspace.noKindInFolder", nounParams(describe(kind, locale).plural))}</p>}
      {entries.map((entry) => isContainer(entry.kind)
        ? <button type="button" key={entry.id} onClick={() => setFolderId(entry.id)}>{entry.kind === "project" ? <FolderKanban size={20}/> : <FolderClosed size={20}/>}<span><UserText>{entry.name}</UserText></span><ChevronRight size={18} className="ow-mirror"/></button>
        : <a key={entry.id} href={filePath(entry)}><ProductIcon kind={kind} size={20}/><span><UserText>{entry.name}</UserText></span><small>{formatActivity(entry.modifiedAt, locale)}</small></a>)}
    </div>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.cancel")}</button></div>
  </Dialog>;
}

/** An entry of the drawer, with what draws it. */
interface DrawerEntry extends NavigationEntry { node: ReactNode }

/**
 * The home page of an app that makes files: a place to start one from a template and to return to recent ones.
 * Any such app can use it as its page; it shows the first kind of file the app declares.
 */
export default function ProductHome({ app, files }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const made = app.kinds?.[0];
  if (!made) throw new Error(`${app.name} makes no files, so it needs a page of its own.`);
  const kind = made.id;
  const product = appName(app, locale);
  const { label, plural } = describe(kind, locale);
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState<Owner>("anyone");
  const [drawer, setDrawer] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [templateTab, setTemplateTab] = useState<"general" | "org">("general");
  const [orgTemplates, setOrgTemplates] = useState<OrgTemplateSummary[]>([]);
  const [creationPolicy, setCreationPolicy] = useState<CreationPolicy>();
  const [dialog, setDialog] = useState<"picker" | "settings" | "help">();
  const [renaming, setRenaming] = useState<WorkspaceFile>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const drawerPanel = useRef<HTMLElement>(null);
  const { phone, view, setView } = useFileLayout();
  const navButton = useRef<HTMLButtonElement>(null);
  const storedSort = usePreference("home-sort");
  const sort: Sort = storedSort && storedSort in sorts ? storedSort as Sort : "opened";
  const templatesHidden = usePreference("templates") === "hidden";
  const supportsOrgTemplates = sharingHere() && isOrgTemplateKind(kind);

  useEffect(() => {
    if (!sharingHere()) return;
    let active = true;
    callCapability<CreationPolicy>("drive.policy.creation.get")
      .then((policy) => { if (active) setCreationPolicy(policy); })
      .catch(() => undefined);
    if (isOrgTemplateKind(kind)) {
      callCapability<OrgTemplateSummary[]>("office.template.org.list", { kind })
        .then((list) => { if (active) setOrgTemplates(list); })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, [kind]);

  const creationDisabledReason = creationPolicy
    ? (!creationPolicy.allowFileCreation
      ? (creationPolicy.reason ?? t("workspace.creationDisabled"))
      : creationPolicy.disabledKinds[kind])
    : undefined;
  const mayCreateHere = !creationDisabledReason;

  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if (composing(event)) return;
      const typing = (event.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]");
      if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
        event.preventDefault();
        search.current?.focus();
      } else if (event.key === "Escape") setDrawer(false);
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);
  useEffect(() => { if (drawer && !phone) drawerPanel.current?.querySelector<HTMLElement>("a:not(.ph-drawer-head)")?.focus(); }, [drawer, phone]);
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
    if (!mayCreateHere) {
      setError(creationDisabledReason ?? t("workspace.creationDisabled"));
      return Promise.resolve();
    }
    const template = made!.templates?.find((entry) => entry.id === templateId);
    return perform(async () => {
      const file = await createFile(kind, null, { templateId, name: template ? templateText(kind, template, "name", locale) : describe(kind, locale).title });
      window.location.hash = filePath(file);
    });
  }
  function createFromOrgTemplate(template: OrgTemplateSummary) {
    if (!mayCreateHere) {
      setError(creationDisabledReason ?? t("workspace.creationDisabled"));
      return Promise.resolve();
    }
    return perform(async () => {
      const file = await callCapability<WorkspaceFile>("office.template.org.use", { id: template.id });
      filesChanged();
      window.location.hash = filePath(file);
    });
  }

  const searching = Boolean(query.trim());
  const byOpening = sort === "opened" || sort === "title";
  const activity = (file: WorkspaceFile) => byOpening ? file.openedAt : file.modifiedAt;
  // Every file of a local workspace belongs to the person using it; other owners arrive with the server.
  // Names are found by the rules of their own language and ordered by the interface language's collation (GLB-047, GLB-048).
  const matches = nameFilter(query, locale);
  const inOrder = byName(locale);
  const shown = owner === "others" ? [] : files.filter((file) => file.kind === kind && !isTrashed(files, file) && matches(file.name))
    .sort((left, right) => sort === "title" ? inOrder(left, right)
      : (activity(right) ?? 0) - (activity(left) ?? 0) || right.modifiedAt - left.modifiedAt);
  const activityText = (file: WorkspaceFile) => {
    const time = activity(file);
    return time ? formatActivity(time, locale) : "—";
  };
  const productTemplates = made.templates ?? [];
  const homeLabel = t("workspace.productHome", { name: product });
  const other = interfaceLocales().find((choice) => choice !== locale);

  const fileMenu = (file: WorkspaceFile) => <Popover className="ph-menu ph-file-menu" align="center" label={t("workspace.actionsForName", { name: file.name })} icon={<EllipsisVertical size={20}/>}>
    <button type="button" onClick={() => setRenaming(file)}><Type size={20}/>{t("workspace.rename")}</button>
    <button type="button" onClick={() => void perform(() => updateFile(file.id, { trashedAt: Date.now() }), "workspace.movedToTrash")}><Trash2 size={20}/>{t("workspace.remove")}</button>
    <a href={filePath(file)} target="_blank" rel="noreferrer"><ExternalLink size={20}/>{t("workspace.openInNewTab")}</a>
    <button type="button" disabled title={t(filesPlace().note)}>
      <CircleCheck size={20}/>{t("workspace.availableOffline")}<span className="ph-switch" aria-hidden/></button>
  </Popover>;

  function closeDrawer() {
    setDrawer(false);
    navButton.current?.focus();
  }

  // What the drawer offers; where each stands is the interface pack's (navigation.ts).
  const appEntry = (entry: AppManifest): DrawerEntry => ({ id: `app:${entry.id}`, type: "app", makesFiles: Boolean(entry.kinds?.length), home: Boolean(entry.home),
    node: <a href={appPath(entry)} aria-current={!entry.home && entry.id === app.id ? "page" : undefined}>
      <ProductIcon kind={entry.id} size={24}/><span>{appName(entry, locale)}</span></a> });
  const drawerEntries: DrawerEntry[] = [
    ...apps().filter((entry) => !entry.home && entry.kinds?.length).map(appEntry),
    ...(phone && !templatesHidden ? [{ id: "action:templates", type: "action" as const,
      node: <button type="button" onClick={() => setGallery(true)}><LayoutGrid size={22}/><span>{t("workspace.templateGallery")}</span></button> }] : []),
    { id: "action:settings", type: "action", node: <button type="button" onClick={() => setDialog("settings")}><Settings size={22}/><span>{t("workspace.settings")}</span></button> },
    { id: "action:help", type: "action", node: <button type="button" onClick={() => setDialog("help")}><CircleHelp size={22}/><span>{t("workspace.helpFeedback")}</span></button> },
    appEntry(homeApp()),
  ];

  const navigation = <nav ref={drawerPanel} className={`ph-drawer ${drawer ? "open" : ""}`} aria-label={t("workspace.mainMenu")} onClick={(event) => {
      if ((event.target as HTMLElement).closest("a, button")) closeDrawer();
    }}>
      <a className="ph-drawer-head" href={appPath(app)} title={homeLabel}><strong>Open</strong><span>{product}</span></a>
      <hr/>
      {/* The apps that make files, the page's own actions and the home app, in the groups the interface pack arranges. */}
      {arrangeNavigation("drawer", drawerEntries).map((entry, index) => entry === NAVIGATION_SEPARATOR ? <hr key={`separator-${index}`}/> : <Fragment key={entry.id}>{entry.node}</Fragment>)}
      <hr/>
      <p className="ph-drawer-foot">{t(filesPlace().name)} · {t(filesPlace().kept)}</p>
    </nav>;

  // The frame of the kind's pictures sets the proportions of the template strip and the file cards.
  const Home = homeFrame();
  const Bar = shellBarFrame();
  return <Home variants={[`ph-frame-${made.frame ?? "page"}`, ...(made.margins ? ["ph-margins"] : [])]} style={{ "--product": app.color } as CSSProperties}
    bar={<Bar
      drawer={<button ref={navButton} type="button" className="ph-icon-button ph-menu-button" aria-label={t("workspace.mainMenu")} title={t("workspace.mainMenu")}
        aria-expanded={drawer} onClick={() => setDrawer(true)}><Menu size={24}/></button>}
      mark={<a className="ph-logo" href={appPath(app)} title={homeLabel}><ProductIcon kind={app.id} size={40}/><span>{product}</span></a>}
      search={<form className="ph-search" role="search" onSubmit={(event) => event.preventDefault()}>
        <button type="submit" aria-label={t("workspace.search")} title={t("workspace.search")}><Search size={22}/></button>
        <input ref={search} type="search" placeholder={t("workspace.search")} aria-label={t("workspace.search")} value={query}
          onChange={(event) => setQuery(event.target.value)}/>
        {query && <button type="button" aria-label={t("workspace.clearSearch")} title={t("workspace.clearSearch")}
          onClick={() => { setQuery(""); search.current?.focus(); }}><X size={22}/></button>}
      </form>}
      language={other && <button type="button" className="ph-language" aria-label={`${t("workspace.language")}: ${other === "en-US" ? "EN" : "中文"}`} title={t("workspace.language")}
        onClick={() => chooseInterfaceLocale(other)}>{other === "en-US" ? "EN" : "中文"}</button>}
      panels={<AppPanels current={app.id}/>}
      launcher={<AppsLauncher current={app.id}/>}
      account={<AccountMenu/>}/>}
    navigation={<>
      {!phone && drawer && <div className="ph-scrim" onClick={() => setDrawer(false)}/>}
      {phone ? <PhoneDrawer open={drawer} onClose={closeDrawer}>{navigation}</PhoneDrawer> : navigation}
    </>}
    templates={!templatesHidden && (!phone || gallery) && !searching && <section className="ph-templates" aria-labelledby="ph-templates-title">
        <div className="ph-templates-inner">
          <div className="ph-templates-head">
            <h2 id="ph-templates-title">{t("workspace.startANewKind", nounParams(label))}</h2>
            {supportsOrgTemplates && <div className="ph-template-tabs" role="tablist" aria-label={t("workspace.templateGallery")}>
              <button type="button" role="tab" className={`ph-template-tab ${templateTab === "general" ? "current" : ""}`}
                aria-selected={templateTab === "general"} onClick={() => setTemplateTab("general")}>
                {t("workspace.templates.general")}
              </button>
              <button type="button" role="tab" className={`ph-template-tab ${templateTab === "org" ? "current" : ""}`}
                aria-selected={templateTab === "org"} onClick={() => setTemplateTab("org")}>
                {t("workspace.templates.organization")}{orgTemplates.length > 0 ? <span className="ph-template-badge">{orgTemplates.length}</span> : null}
              </button>
            </div>}
            {(productTemplates.length > 0 || orgTemplates.length > 0) && <><button type="button" className="ph-gallery-button" aria-expanded={gallery}
              onClick={() => setGallery(!gallery)}>{t("workspace.templateGallery")}{gallery ? <ChevronsDownUp size={18}/> : <ChevronsUpDown size={18}/>}</button>
              <span className="ph-separator" aria-hidden/></>}
            <Popover className="ph-menu" label={t("workspace.moreOptions")} icon={<EllipsisVertical size={20}/>}>
              <button type="button" onClick={() => writePreference("templates", "hidden")}>{t("workspace.hideAllTemplates")}</button>
            </Popover>
          </div>
          {creationDisabledReason && <p className="ph-policy-note" role="status">{creationDisabledReason}</p>}
          {templateTab === "org" && supportsOrgTemplates ? <div className={`ph-template-row ${gallery ? "expanded" : ""}`} role="tabpanel">
            {orgTemplates.length === 0 && <p className="ph-template-empty">{t("workspace.templates.organizationEmpty")}</p>}
            {orgTemplates.map((template) => <button type="button" className="ph-template" key={template.id}
              disabled={!mayCreateHere} title={creationDisabledReason || template.description || template.title}
              onClick={() => void createFromOrgTemplate(template)}>
              <span className="ph-template-preview"><Miniature kind={kind} preview={template.preview}/></span>
              <span className="ph-template-caption"><strong><UserText>{template.title}</UserText></strong><small>{template.category}</small></span>
            </button>)}
          </div> : <div className={`ph-template-row ${gallery ? "expanded" : ""}`} role="tabpanel">
            <button type="button" className="ph-template" disabled={!mayCreateHere} title={creationDisabledReason} onClick={() => void create()}>
              <span className="ph-template-preview ph-template-blank"><NewMark size={56}/></span>
              <span className="ph-template-caption"><strong>{t("workspace.blankKind", nounParams(label))}</strong></span>
            </button>
            {productTemplates.map((template) => <button type="button" className="ph-template" key={template.id}
              disabled={!mayCreateHere} title={creationDisabledReason} onClick={() => void create(template.id)}>
              <span className="ph-template-preview"><Miniature kind={kind} templateId={template.id}/></span>
              <span className="ph-template-caption"><strong>{templateText(kind, template, "name", locale)}</strong><small>{templateText(kind, template, "subtitle", locale)}</small></span>
            </button>)}
          </div>}
        </div>
      </section>}
    recent={<section className="ph-recent" aria-labelledby="ph-recent-title">
        <div className={`ph-recent-head ${view}`}><div className="ph-width">
          <h2 id="ph-recent-title">{searching ? t("workspace.searchResults") : t("workspace.recentKinds", nounParams(plural))}</h2>
          <div className="ph-owner">
            <Popover className="ph-menu ph-select" align="start" label={t(owners[owner])} icon={<>{t(owners[owner])}<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M7 10l5 5 5-5z"/></svg></>}>
              {(Object.keys(owners) as Owner[]).map((entry) => <button type="button" key={entry} role="menuitemradio" aria-checked={owner === entry}
                onClick={() => setOwner(entry)}>{owner === entry ? <Check size={18}/> : <i/>}{t(owners[entry])}</button>)}
            </Popover>
          </div>
          {view === "list" && <span className="ph-sort-label">{t(sorts[sort])}</span>}
          <div className="ph-recent-tools">
            <button type="button" className="ph-icon-button" aria-label={t(view === "grid" ? "workspace.listView" : "workspace.gridView")}
              title={t(view === "grid" ? "workspace.listView" : "workspace.gridView")} onClick={() => setView(view === "grid" ? "list" : "grid")}>
              {view === "grid" ? <List size={24}/> : <LayoutGrid size={22}/>}</button>
            <Popover className="ph-menu" label={t("workspace.sortOptions")} icon={<ArrowDownAZ size={24}/>}>
              {(Object.keys(sorts) as Sort[]).map((entry) => <button type="button" key={entry} role="menuitemradio" aria-checked={sort === entry}
                onClick={() => writePreference("home-sort", entry)}>{sort === entry ? <Check size={18}/> : <i/>}{t(sorts[entry])}</button>)}
            </Popover>
            <button type="button" className="ph-icon-button" aria-label={t("workspace.openFilePicker")} title={t("workspace.openFilePicker")}
              onClick={() => setDialog("picker")}><Folder size={22}/></button>
          </div>
        </div></div>

        {error && <p className="ph-width error" role="alert">{error} <button type="button" className="icon-button" aria-label={t("workspace.dismissError")} onClick={() => setError("")}><X size={16}/></button></p>}
        {shown.length === 0 && <div className="ph-empty">
          <strong>{searching ? t("workspace.noMatchingKinds", nounParams(plural)) : t("workspace.noKindsYet", nounParams(plural))}</strong>
          <p>{searching ? "" : owner === "others" ? t("workspace.filesOwnedByOtherPeopleAppear")
            : phone ? t("workspace.createNewKind", nounParams(label)) : t("workspace.selectABlankFileOrChoose")}</p>
          {searching && <button type="button" className="secondary" onClick={() => setQuery("")}>{t("workspace.clearSearch")}</button>}
        </div>}
        {shown.length > 0 && view === "grid" && <div className="ph-width ph-grid">
          {shown.map((file) => <article className="ph-card" key={file.id}>
            <a className="ph-card-thumb" href={filePath(file)} tabIndex={-1} aria-hidden="true">
              <Cover file={file}><Miniature kind={kind} templateId={file.templateId} preview={file.preview}/></Cover></a>
            <div className="ph-card-meta">
              <a className="ph-card-title" href={filePath(file)} title={file.name}><UserText>{file.name}</UserText></a>
              <div className="ph-card-row"><ProductIcon kind={kind} size={20}/>
                <span>{t(byOpening ? "workspace.opened" : "workspace.modified")} <time>{activityText(file)}</time></span></div>
              {fileMenu(file)}
            </div>
          </article>)}
        </div>}
        {shown.length > 0 && view === "list" && <div className="ph-width ph-list">
          {(sort === "title" ? [{ label: "", files: shown }] : groupByDay(shown, activity)).map((section) => <Fragment key={section.label}>
            {section.label && <h3>{t(section.label)}</h3>}
            {section.files.map((file) => <div className="ph-list-row" key={file.id}>
              <a href={filePath(file)} aria-label={t("workspace.openName", { name: file.name })}><ProductIcon kind={kind} size={20}/><span><UserText>{file.name}</UserText></span></a>
              <span className="ph-list-owner">{t("workspace.me")}</span>
              <time>{activityText(file)}</time>
              <span className="ph-list-more">{fileMenu(file)}</span>
            </div>)}
          </Fragment>)}
        </div>}
      </section>}
    create={(phone || templatesHidden) && !searching && <button type="button" className="ph-fab" disabled={!mayCreateHere}
      aria-label={t("workspace.createNewKind", nounParams(label))}
      title={creationDisabledReason ?? t("workspace.createNewKind", nounParams(label))} onClick={() => void create()}><Plus size={24}/></button>}
    overlays={<>
      {notice && <div className="toast" role="status"><Check size={18}/>{t(notice)}</div>}
    {renaming && <FileDialog action={{ type: "name", file: renaming }} files={files} onClose={() => setRenaming(undefined)}
      onSubmit={async (value) => { await updateFile(renaming.id, { name: value }); setNotice("workspace.nameSaved"); }}/>}
    {dialog === "picker" && <FilePicker kind={kind} files={files} onClose={() => setDialog(undefined)}/>}
    {dialog === "settings" && <SettingsDialog onClose={() => setDialog(undefined)}/>}
    {dialog === "help" && <HelpDialog onClose={() => setDialog(undefined)}/>}
    </>}/>;
}
