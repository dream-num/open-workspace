import { documentRoute } from "@open-workspace/core/navigation";
import { isPanelPinned, PanelButtons, togglePanel, togglePanelPinned, useOpenPanel, usePanelApps, usePinnedPanels } from "./panels";
import { ArrowLeft, ChevronRight, CircleHelp, ExternalLink, File, FolderClosed, FolderKanban, Grip, HardDrive, Pin, PinOff } from "./ui/icons";
import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ModalProps, PopoverProps } from "./overlays";
export { PopoverPlacement, type PopoverPlacementOptions } from "./overlays/placement";
import { isSuiteEnabled, sessionScope, useSession } from "./account";
import { useDelegatedAdminScopes } from "./admin";
import { administers } from "@open-workspace/core/organization";
import { appFor, appIdentityName, appName, apps, panelLabel, turnedOff, type AppManifest } from "./apps";
import { useBrand, type BrandLink } from "./brand";
import { useLocale, useT } from "./i18n";
import { composing, embedded, limited, limitedInput, NAME_LENGTH, UserText } from "./text";
import { ancestry, can, isContainer, isTrashed, type WorkspaceFile } from "./model";
import { arrangeNavigation, navigationGroups, type NavigationEntry } from "./navigation";
import workspaceMark from "/favicon.svg?no-inline";
import { currentPack, loadSkinPart } from "./interface";

/** Pieces shared by the file manager, the app home pages and the editor shell. */

export const filePath = (file: WorkspaceFile) =>
  file.kind === "folder" || file.kind === "project" ? `#/${file.kind}/${file.id}` : `#${documentRoute(file.id)}`;
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The same open, folded W appears on workspace entry pages and in the browser tab. */
export function WorkspaceMark({ size = 28 }: { size?: number }) {
  return <span className="product-icon" style={{ width: size, height: size }} aria-hidden>
    <svg width={size} height={size} viewBox="0 0 32 32" fill="var(--ow-color-on-surface)">
      <use href={`${workspaceMark}#workspace`}/>
    </svg>
  </span>;
}

/** The four workspace colors meet at the cut in the center of the create mark. */
export function NewMark({ size }: { size: number }) {
  return <svg className="new-mark" width={size} height={size} viewBox="0 0 56 56" aria-hidden>
    <path fill="#fd8b3f" d="M0 23.5h24v9H0z"/>
    <path fill="#02b6ca" d="M23.5 32h9v24h-9z"/>
    <path fill="#5c99ff" d="M23.5 23.5H56v9H23.5z"/>
    <path fill="#b37af6" d="M23.5 0h9v23.5l-9 9Z"/>
  </svg>;
}

/** Where an app lives. The home app has the addresses no other app claims, starting with the bare one. */
export const appPath = (app: AppManifest) => app.home ? "#/" : `#/${app.id}`;

export function AppDisplayName({ app }: { app: AppManifest }) {
  const Identity = app.Identity;
  if (!Identity) return appName(app);
  return <Identity>{identity => identity ? appIdentityName(app, identity) : appName(app)}</Identity>;
}

/**
 * An app's mark, named by the app or by a kind of file it makes: the app's own drawing when it has one,
 * otherwise a soft tile in a tint of the app color with the icon in a deeper shade of it.
 */
export function ProductIcon({ kind, size = 24 }: { kind: string; size?: number }) {
  const app = appFor(kind);
  if (app?.Mark) return <span className="product-icon" style={{ width: size, height: size }} aria-hidden><app.Mark size={size}/></span>;
  const marks = currentPack()?.icons?.products;
  const color = marks && app && Object.hasOwn(marks.colors, app.id) ? marks.colors[app.id] : undefined;
  const Icon = app?.icon ?? File;
  // In a list or a menu the mark is too small for a tile: there the glyph stands alone, in the app color.
  const bare = size <= 20;
  const glyphSize = bare ? size : size <= 26 ? 16 : size <= 34 ? 20 : size <= 44 ? 24 : size <= 64 ? 32 : 48;
  const radius = size <= 28 ? 6 : size <= 36 ? 8 : size <= 48 ? 12 : 16;
  const borderRadius = size <= 48 ? `min(${radius}px, var(--ow-radius-md, 12px))` : `${radius}px`;
  return <span className={`product-icon ${bare ? "bare" : ""}`} style={{ width: size, height: size, "--product": color ?? app?.color } as CSSProperties} aria-hidden>
    <span style={{ borderRadius }}>
      {color && marks && app
        ? <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <use href={`${marks.sprite}#app-${app.id}`}/>
        </svg>
        : <Icon size={glyphSize} filled/>}
    </span>
  </span>;
}

// The layers over a page are built on Base UI, which is loaded apart from the first page. The download starts
// here, alongside that page, so a menu is ready by the time anyone reaches for one.
const overlays = import("./overlays");
const PopoverMenu = lazy(() => overlays.then((module) => ({ default: module.PopoverMenu })));
const ModalDialog = lazy(() => overlays.then((module) => ({ default: module.ModalDialog })));
const ShareDialogPart = lazy(() => Promise.all([import("./sharing/ShareDialog"), loadSkinPart("sharing"), loadSkinPart("people")]).then(([module]) => module));

/** Google's Share dialog for a file the workspace server keeps (sharing/ShareDialog.tsx), loaded when first opened. */
export function ShareDialog(props: { file: WorkspaceFile; files: WorkspaceFile[]; initialRole?: "viewer" | "editor"; onClose: () => void }) {
  return <Suspense fallback={null}><ShareDialogPart {...props}/></Suspense>;
}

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
  const { icon, label, className = "", title, customTooltip } = props;
  return <Suspense fallback={<span className={`popover ${className}`}>
    <button
      type="button"
      className="popover-trigger"
      aria-label={label}
      title={customTooltip ? undefined : (title ?? label)}
      data-ow-custom-tooltip={customTooltip ? "" : undefined}
      aria-haspopup="dialog"
      aria-expanded="false"
      onClick={() => setWanted(true)}
    >{icon}</button>
  </span>}>
    <PopoverMenu {...props} startOpen={wanted}/>
  </Suspense>;
}

/** App-contributed status widgets rendered in the workspace header (e.g. notifications/sync). */
export function HeaderStatusWidgets() {
  const session = useSession();
  const headers = apps().filter((app) => app.header && !turnedOff(app, session?.servicesOff));
  return <>{headers.map(({ id, header: Header }) => Header && <Suspense key={id} fallback={null}><Header/></Suspense>)}</>;
}

/** Workspace Help button, merging optional page-specific `help` extras (such as Drive's Quick guide). */
export function HelpTrigger({ help }: { help?: { label: string; action: string; open(): void } }) {
  const t = useT();
  return help ? (
    <Popover className="workspace-help" label={help.label} icon={<CircleHelp size={24}/>}>
      <button type="button" onClick={help.open}>{help.action}</button>
      <a href="#/help">{t("workspace.help.title")}</a>
    </Popover>
  ) : (
    <a className="ow-help-trigger" href="#/help" aria-label={t("workspace.help.title")} title={t("workspace.help.title")} data-testid="topbar-help-button">
      <CircleHelp size={24}/>
    </a>
  );
}

/** The nine-dot apps launcher button and its grouped popover card. */
export function AppsLauncherButton({ current }: { current: string }) {
  const t = useT();
  return (
    <Popover className="apps" label={t("workspace.apps")} icon={<Grip size={24}/>} offset={8}>
      <LauncherApps current={current}/>
    </Popover>
  );
}

/**
 * The apps behind the nine-dot button: the apps this person is offered and their organization's links, in the groups
 * the interface pack arranges them in (navigation.ts), each group a card of tiles. It closes when an app is chosen, on
 * Escape, and on a click anywhere else.
 */
export function AppsLauncher({ current, help, beforeLauncher }: { current: string; beforeLauncher?: ReactNode; help?: { label: string; action: string; open(): void } }) {
  return <><PanelButtons/><HeaderStatusWidgets/><HelpTrigger help={help}/>{beforeLauncher}<AppsLauncherButton current={current}/></>;
}

const LAUNCHER_COMMUNICATION = new Set(["mail", "meet", "chat", "calendar", "contacts", "groups"]);
const LAUNCHER_FILES = new Set(["drive", "doc", "smartdoc", "sheet", "slide", "base", "board", "pdf", "forms"]);
const LAUNCHER_WORKSPACE = new Set(["copilot", "decisions", "flows", "approvals", "sites", "company", "admin"]);

function launcherGroupOf(app: AppManifest): string {
  if (LAUNCHER_COMMUNICATION.has(app.id)) return "communication";
  if (LAUNCHER_FILES.has(app.id) || app.home || Boolean(app.kinds?.length && app.service === "office")) return "files";
  if (LAUNCHER_WORKSPACE.has(app.id)) return "workspace";
  return "more";
}

/**
 * Returns the workspace apps and organization links this person is permitted to see, as `LauncherEntry[]`, shared by
 * both the nine-dot launcher and persistent navigation rails (`arrangeNavigation("rail", ...)`).
 */
export function useOfferedWorkspaceEntries(): LauncherEntry[] {
  const who = useSession();
  const principal = who?.principal;
  const fullAdmin = principal?.scopes.includes("admin") || administers(principal?.workspace?.role);
  const organization = principal?.workspace;
  const delegated = useDelegatedAdminScopes(organization && organization.role !== "guest" && !fullAdmin && apps().some((app) => app.id === "admin")
    ? sessionScope(who) : undefined);
  // An app that is there for some people and not for others says so itself, as the navigation mounts.
  const [offered, setOffered] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let live = true;
    for (const app of apps()) {
      if (app.offered) void app.offered().then((yes) => { if (live && yes) setOffered((known) => new Set(known).add(app.id)); }, () => {});
    }
    return () => { live = false; };
  }, []);
  const shown = apps().filter((app) => !app.account && !turnedOff(app, who?.servicesOff) && (!app.requiresModel || Boolean(who?.modelsConfigured)) && (!app.requiresSuite || isSuiteEnabled(who, app.requiresSuite)) && (!app.offered || offered.has(app.id)) && (!app.scope || principal?.scopes.includes(app.scope)
    || (app.scope === "admin" && (fullAdmin || (app.id === "admin" && Boolean(delegated?.scopes.length || delegated?.roleAssignments.length))))));
  const brand = useBrand();
  const links = brand?.navigation ?? [];
  return [
    ...shown.map((app): LauncherEntry => ({ id: `app:${app.id}`, type: "app", makesFiles: Boolean(app.kinds?.length), home: Boolean(app.home), group: launcherGroupOf(app), app })),
    ...links.map((link, index): LauncherEntry => ({ id: `link:${index}`, type: "link", link })),
  ];
}

function LauncherApps({ current }: { current: string }) {
  const t = useT();
  const locale = useLocale();
  const panelApps = usePanelApps();
  const openPanelId = useOpenPanel();
  usePinnedPanels();
  const menuPanels = panelApps.filter((app) => app.sidePanel?.defaultPinned === false || Boolean(app.sidePanel?.route));
  const brand = useBrand();
  const entries = useOfferedWorkspaceEntries();
  const compactLauncher = currentPack()?.capabilities?.launcherStyle === "list";
  const tile = (entry: LauncherEntry) => entry.app
    ? <a key={entry.id} href={appPath(entry.app)} aria-current={entry.app.id === current ? "page" : undefined}
      className={entry.app.state === "planned" ? "planned" : undefined} title={entry.app.state === "planned" ? t("workspace.planned.notYet") : undefined}>
      <ProductIcon kind={entry.app.id} size={compactLauncher ? 24 : 40}/><span><AppDisplayName app={entry.app}/></span>
      {entry.app.count && entry.app.state !== "planned" && <LauncherCount count={entry.app.count}/>}
    </a>
    : entry.link && <a key={entry.id} href={entry.link.href} {...(entry.link.href.startsWith("#/") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
      <span className="apps-link-mark" aria-hidden>{[...entry.link.label.trim()][0]?.toLocaleUpperCase() ?? ""}</span><span><UserText>{entry.link.label}</UserText></span>
    </a>;
  const groups = navigationGroups(arrangeNavigation("launcher", entries));
  const appGroups = groups.filter((group) => group.length > 0 && group.some((entry) => entry.app));
  const linkGroups = groups.filter((group) => group.length > 0 && group.every((entry) => entry.link));
  const showTitles = appGroups.length > 1;
  const groupTitleOf = (group: LauncherEntry[]) => {
    const key = group[0]?.group;
    if (!key) return "";
    const messageId = `workspace.apps.group.${key}`;
    const label = t(messageId);
    return label === messageId ? "" : label;
  };
  return <>
    <div className="apps-card">
      {appGroups.length === 0 ? <div className="apps-group"><div className="apps-group-grid"/></div> : appGroups.map((group, index) => {
        const title = showTitles ? groupTitleOf(group) : "";
        return <section key={group[0]?.group ?? index} className="apps-group" aria-label={title || undefined}>
          {title && <h3 className="apps-group-title">{title}</h3>}
          <div className="apps-group-grid">{group.map(tile)}</div>
        </section>;
      })}
    </div>
    {linkGroups.map((group, index) => (
      <div key={`links-${index}`} className="apps-links" role="group" aria-label={brand?.name ?? undefined}>{group.map(tile)}</div>
    ))}
    {menuPanels.length > 0 && <div className="apps-panels" role="group" aria-label={t("workspace.apps.quickTools")}>
      {menuPanels.map((app) => {
        const panel = app.sidePanel!;
        const Icon = panel.icon;
        const label = panelLabel(app, locale);
        const pinned = isPanelPinned(app);
        const pinTitle = t(pinned ? "workspace.apps.unpinPanel" : "workspace.apps.pinPanel", { name: label });
        return <div key={app.id} className="apps-panel-row" data-panel-menu-item={app.id}>
          <button type="button" className="apps-panel-open" aria-pressed={openPanelId === app.id}
            onClick={() => togglePanel(app.id)}>
            <Icon size={20}/>
            <span>{label}</span>
          </button>
          <div className="apps-panel-actions">
            {panel.route && <a className="apps-panel-full" href={panel.route} aria-label={t("workspace.apps.openFullPage", { name: label })} title={t("workspace.apps.openFullPage", { name: label })}>
              <ExternalLink size={16}/>
            </a>}
            <button type="button" className={`apps-panel-pin ${pinned ? "pinned" : ""}`} aria-pressed={pinned} aria-label={pinTitle} title={pinTitle}
              data-panel-pin={app.id} onClick={(event) => { event.stopPropagation(); togglePanelPinned(app); }}>
              {pinned ? <PinOff size={16}/> : <Pin size={16}/>}
            </button>
          </div>
        </div>;
      })}
    </div>}
  </>;
}

/** An entry of the launcher or rail: an app this person is offered, or a link their organization added. */
export interface LauncherEntry extends NavigationEntry {
  app?: AppManifest;
  link?: BrandLink;
}

/** The number on an app's tile in the launcher or rail, read when mounted: nothing when there is nothing waiting. */
export function LauncherCount({ count }: { count: () => Promise<number> }) {
  const t = useT();
  const [value, setValue] = useState(0);
  useEffect(() => {
    let live = true;
    void count().then((found) => { if (live) setValue(found); }, () => {});
    return () => { live = false; };
  }, [count]);
  return value > 0 ? <span className="apps-count" aria-label={t("workspace.unreadCount", { count: value })}>{value > 99 ? "99+" : value}</span> : null;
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
    : action.type === "folder" ? t("workspace.untitledFolder") : action.type === "project" ? t("workspace.untitledProject") : "");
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
  // A folder cannot go into itself or into anything it holds, nor into one the person may not add to.
  const allowed = (folder: WorkspaceFile) => can(folder, "canCreateChild")
    && !moved.some((file) => file.id === folder.id || ancestry(files, folder).some((parent) => parent.id === file.id));
  const current = live.find((file) => file.id === place);
  const inProject = current ? [...ancestry(files, current), current][0].kind === "project" : false;
  const choices = place === undefined ? live.filter((file) => file.kind === "project" && allowed(file))
    : live.filter((file) => file.kind === "folder" && file.parentId === place && allowed(file));
  const title = action.type === "name" ? t("workspace.rename") : action.type === "folder" ? t("workspace.newFolder") : action.type === "project" ? t("workspace.newProject")
    : action.type === "purge" ? t("workspace.deleteForever")
      : moved.length === 1 ? t("workspace.moveName", { name: embedded(moved[0].name) }) : t("workspace.moveItems", { count: moved.length });
  const unchanged = action.type === "move" && (place === undefined || moved.every((file) => file.parentId === place));
  return <Modal className="file-dialog" labelledBy="dialog-title" onClose={onClose} focus={field}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      try { await onSubmit(action.type === "move" ? place ?? "" : limited(value.trim(), NAME_LENGTH)); onClose(); } catch (error) { setError(errorText(error)); setBusy(false); }
    }}>
      <h2 id="dialog-title">{title}</h2>
      {action.type === "purge" ? <p>{action.files.length === 1 ? (() => {
        // The name is set in bold where the translation puts it.
        const [before, after] = t(isContainer(action.files[0].kind) ? "workspace.folderWillBeDeleted"
          : "workspace.fileWillBeDeleted", { name: "\u0000" }).split("\u0000");
        return <>{before}<strong><UserText>{action.files[0].name}</UserText></strong>{after}</>;
      })() : t("workspace.itemsWillBeDeleted", { count: action.files.length })}</p>
        : action.type === "move" ? <div className="move-browser">
          <div className="move-place">
            {place !== undefined && <button type="button" aria-label={t("workspace.back")} title={t("workspace.back")}
              onClick={() => setPlace(current && current.kind !== "project" ? current.parentId : undefined)}><ArrowLeft size={20} className="ow-mirror"/></button>}
            <strong>{place === undefined ? t("workspace.allLocations") : current ? <UserText>{current.name}</UserText> : t("workspace.myFiles")}</strong>
          </div>
          <div className="move-list" role="listbox" aria-label={t("workspace.destination")}>
            {place === undefined && <button type="button" role="option" aria-selected={false} onClick={() => setPlace(null)}>
              <HardDrive size={20}/><span>{t("workspace.myFiles")}</span><ChevronRight size={20} className="ow-mirror"/></button>}
            {choices.map((folder) => <button type="button" role="option" aria-selected={false} key={folder.id} onClick={() => setPlace(folder.id)}>
              {folder.kind === "project" ? <FolderKanban size={20}/> : <FolderClosed size={20} fill="currentColor"/>}<span><UserText>{folder.name}</UserText></span><ChevronRight size={20} className="ow-mirror"/></button>)}
            {place !== undefined && choices.length === 0 && <p>{t(inProject || current ? "workspace.noFoldersInHere" : "workspace.noFoldersInMyFiles")}</p>}
          </div>
        </div>
          : <input ref={field} aria-label={t("workspace.name")} value={value} dir={value ? "auto" : undefined} onChange={(event) => setValue(limitedInput(event, NAME_LENGTH))}
            onKeyDown={(event) => { if (event.key === "Enter" && composing(event)) event.preventDefault(); }} autoFocus required/>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("workspace.cancel")}</button>
        <button className="text-button" disabled={busy || (naming && !value.trim()) || unchanged}>
          {action.type === "purge" ? t("workspace.deleteForever2") : action.type === "move" ? t("workspace.move") : action.type === "name" ? t("workspace.oK") : t("workspace.create")}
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
