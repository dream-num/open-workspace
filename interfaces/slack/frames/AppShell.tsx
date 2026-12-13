import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { appName, type AppManifest } from "@open-workspace/client-core/apps";
import { useBrand } from "@open-workspace/client-core/brand";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import type { AppShellProps } from "@open-workspace/client-core/frames/places";
import { setAppShellElement, ShellSlot, syncOuterFrameInsets } from "@open-workspace/client-core/frames/shell-store";
import { useT } from "@open-workspace/client-core/i18n";
import { arrangeNavigation, NAVIGATION_SEPARATOR } from "@open-workspace/client-core/navigation";
import { appPath, Popover, PopoverPlacement, useOfferedWorkspaceEntries, WorkspaceMark, type LauncherEntry } from "@open-workspace/client-core/shell";
import { ClipboardList, File, FileText, FolderClosed, Menu, MessageSquarePlus, Plus, Presentation, SquareSplitHorizontal, Table, X } from "@open-workspace/client-core/ui/icons";

const FILE_RAIL_COLLAPSED_KEY = "ow.slack.fileRailCollapsed";

function readCollapsedPreference(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(FILE_RAIL_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsedPreference(collapsed: boolean) {
  try {
    localStorage.setItem(FILE_RAIL_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function RailLabel({ app }: { app: AppManifest }) {
  const Identity = app.Identity;
  if (Identity) return <Identity>{(identity) => identity?.name || appName(app)}</Identity>;
  return <>{appName(app)}</>;
}

function RailItem({ entry, active, onSelect }: { entry: LauncherEntry; active: boolean; onSelect?: () => void }) {
  const app = entry.app;
  if (!app) return null;
  const Icon = app.icon ?? File;
  const label = appName(app);
  return (
    <a
      className={active ? "ow-slack-rail-item active" : "ow-slack-rail-item"}
      href={appPath(app)}
      aria-current={active ? "page" : undefined}
      title={label}
      onClick={onSelect}
    >
      <span className="ow-slack-rail-tile" aria-hidden>
        <Icon size={20} filled={active}/>
      </span>
      <span className="ow-slack-rail-label"><RailLabel app={app}/></span>
    </a>
  );
}

interface CreateItem {
  id: string;
  href: string;
  icon: typeof Plus;
  color: string;
  title: string;
  desc: string;
}

function RailCreateMenu({ offered }: { offered: readonly LauncherEntry[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const byId = new Map(offered.filter((entry) => entry.app).map((entry) => [entry.app!.id, entry.app!]));
  const items: CreateItem[] = [];
  const push = (
    id: string,
    href: string,
    icon: typeof Plus,
    title: string,
    desc: string,
  ) => {
    const app = byId.get(id);
    if (app) items.push({ id, href, icon, color: app.color, title, desc });
  };
  push("chat", "#/chat", MessageSquarePlus, t("workspace.interface.createMessage"), t("workspace.interface.createMessageDesc"));
  push("doc", "#/doc", FileText, t("workspace.interface.createDoc"), t("workspace.interface.createDocDesc"));
  push("sheet", "#/sheet", Table, t("workspace.interface.createSheet"), t("workspace.interface.createSheetDesc"));
  push("slide", "#/slide", Presentation, t("workspace.interface.createSlide"), t("workspace.interface.createSlideDesc"));
  push("forms", "#/forms", ClipboardList, t("workspace.interface.createForm"), t("workspace.interface.createFormDesc"));
  push("drive", "#/files", FolderClosed, t("workspace.interface.createFiles"), t("workspace.interface.createFilesDesc"));
  if (items.length === 0) return null;
  return (
    <Popover
      className="ow-slack-create"
      label={t("workspace.interface.create")}
      icon={open ? <X size={18}/> : <Plus size={20}/>}
      onOpenChange={setOpen}
    >
      <div className="ow-slack-create-head">{t("workspace.interface.create")}</div>
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <a key={item.id} className="ow-slack-create-item" href={item.href}>
            <span className="ow-slack-create-icon" style={{ "--product": item.color } as CSSProperties} aria-hidden>
              <Icon size={18}/>
            </span>
            <span className="ow-slack-create-text">
              <span className="ow-slack-create-title">{item.title}</span>
              <span className="ow-slack-create-desc">{item.desc}</span>
            </span>
          </a>
        );
      })}
    </Popover>
  );
}

/**
 * Slack-style persistent outer workspace shell (U9, docs/ui/slack/shell.md):
 * - Full-width 40px top bar hosting the active page's `barSearch`, `panels`, `status`, and `help`
 * - Persistent 70px left navigation rail with monochrome icons, workspace mark, and `theme` / `apps` / `account` foot
 * - Collapsible rail in `file` mode with device-local persistence
 * - Independent 6px-rounded `aside` card (`PanelHost`) separated by a 4px chrome gutter
 * - Phone drawer at <= 767px and zero chrome in `immersive` mode
 */
export function AppShell({
  mode,
  currentAppId,
  banner,
  panels,
  status,
  help,
  apps,
  theme,
  account,
  aside,
  overlays,
  children,
}: AppShellProps) {
  const t = useT();
  const brand = useBrand();
  const form = useFormFactor();
  const phone = form === "mobile";
  const immersive = mode === "immersive";
  const fileMode = mode === "file";

  const [fileRailCollapsed, setFileRailCollapsed] = useState(readCollapsedPreference);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const railHidden = immersive || phone || (fileMode && fileRailCollapsed);
  const ref = useCallback((el: HTMLDivElement | null) => { setAppShellElement(el); }, []);

  useEffect(() => {
    syncOuterFrameInsets({
      top: immersive ? "0px" : "40px",
      start: railHidden ? "0px" : "70px",
    });
    return () => syncOuterFrameInsets({});
  }, [immersive, railHidden]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  const offered = useOfferedWorkspaceEntries();
  const railEntries = arrangeNavigation("rail", offered).filter(
    (entry): entry is LauncherEntry => entry !== NAVIGATION_SEPARATOR && Boolean(entry.app),
  );
  const adminApp = offered.find((entry) => entry.id === "app:admin")?.app;
  const homeHref = offered.some((entry) => entry.id === "app:chat") ? "#/chat" : "#/";

  const toggleFileRail = () => {
    setFileRailCollapsed((prev) => {
      const next = !prev;
      writeCollapsedPreference(next);
      return next;
    });
  };

  if (immersive) {
    return (
      <div ref={ref} className="ow-app ow-slack-app" data-shell-mode={mode}>
        {banner}
        <div className="ow-app-body ow-slack-main">{children}</div>
        {overlays}
      </div>
    );
  }

  const brandMark = brand?.mark?.url ?? brand?.logo?.url;

  return (
    <div
      ref={ref}
      className="ow-app ow-slack-app"
      data-shell-mode={mode}
      data-rail-collapsed={fileMode && fileRailCollapsed ? "true" : undefined}
    >
      {banner}
      <header className="ow-app-bar ow-slack-bar" data-testid="slack-topbar">
        <div className="ow-slack-bar-start">
          {phone && (
            <button
              type="button"
              className="ow-slack-bar-btn"
              aria-label={t("workspace.mainMenu")}
              title={t("workspace.mainMenu")}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((open) => !open)}
              data-testid="slack-phone-menu"
            >
              <Menu size={18}/>
            </button>
          )}
          {!phone && fileMode && (
            <button
              type="button"
              className="ow-slack-bar-btn"
              aria-label={t("workspace.interface.toggleRail")}
              title={t("workspace.interface.toggleRail")}
              aria-expanded={!fileRailCollapsed}
              onClick={toggleFileRail}
              data-testid="slack-rail-toggle"
            >
              <SquareSplitHorizontal size={18}/>
            </button>
          )}
          {(phone || (fileMode && fileRailCollapsed)) && (
            <a className="ow-slack-bar-home" href={homeHref} aria-label={brand?.name ?? "Open Workspace"}>
              {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark size={18}/>}
            </a>
          )}
        </div>
        <div className="ow-slack-bar-search">
          <ShellSlot name="barSearch"/>
        </div>
        <div className="ow-slack-bar-end">
          {panels}
          {status}
          {adminApp && (() => {
            const AdminIcon = adminApp.icon ?? File;
            const label = appName(adminApp);
            return (
              <a
                className="ow-slack-bar-btn"
                href={appPath(adminApp)}
                aria-label={label}
                title={label}
                aria-current={currentAppId === "admin" ? "page" : undefined}
                data-testid="slack-topbar-admin"
              >
                <AdminIcon size={18} filled={currentAppId === "admin"}/>
              </a>
            );
          })()}
          {help}
        </div>
      </header>
      <div className="ow-slack-body">
        {!railHidden && (
          <nav className="ow-app-rail ow-slack-rail" aria-label={t("workspace.interface.workspaceNav")} data-testid="slack-rail">
            <a className="ow-slack-workspace-badge" href={homeHref} aria-label={brand?.name ?? "Open Workspace"} title={brand?.name ?? "Open Workspace"}>
              {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark size={22}/>}
            </a>
            <div className="ow-slack-rail-items">
              {railEntries.map((entry) => {
                const isDriveFamily = Boolean(
                  entry.app?.home
                  && currentAppId
                  && offered.some((candidate) => candidate.app?.id === currentAppId && candidate.app?.service === "office"),
                );
                return (
                  <RailItem key={entry.id} entry={entry} active={entry.app?.id === currentAppId || isDriveFamily}/>
                );
              })}
            </div>
            <div className="ow-slack-rail-foot">
              <PopoverPlacement side="right" align="end" offset={21}>
                <RailCreateMenu offered={offered}/>
                {theme}
                {apps}
                {account}
              </PopoverPlacement>
            </div>
          </nav>
        )}
        <div className="ow-slack-stage">
          <div className="ow-app-body ow-slack-main">{children}</div>
          {aside}
        </div>
      </div>
      {phone && drawerOpen && (
        <>
          <div className="ow-slack-drawer-scrim" onClick={() => setDrawerOpen(false)} aria-hidden/>
          <aside className="ow-slack-drawer" aria-label={t("workspace.interface.workspaceNav")} data-testid="slack-phone-drawer">
            <div className="ow-slack-drawer-head">
              <a className="ow-slack-workspace-badge" href={homeHref} onClick={() => setDrawerOpen(false)}>
                {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark size={20}/>}
              </a>
              <span className="ow-slack-drawer-brand">{brand?.name ?? "Open Workspace"}</span>
              <button
                type="button"
                className="ow-slack-bar-btn"
                aria-label={t("workspace.close")}
                onClick={() => setDrawerOpen(false)}
              >
                <X size={18}/>
              </button>
            </div>
            <div className="ow-slack-drawer-list">
              {railEntries.map((entry) => {
                const isDriveFamily = Boolean(
                  entry.app?.home
                  && currentAppId
                  && offered.some((candidate) => candidate.app?.id === currentAppId && candidate.app?.service === "office"),
                );
                return (
                  <RailItem
                    key={entry.id}
                    entry={entry}
                    active={entry.app?.id === currentAppId || isDriveFamily}
                    onSelect={() => setDrawerOpen(false)}
                  />
                );
              })}
            </div>
            <div className="ow-slack-drawer-foot">
              {theme}
              {apps}
              {account}
            </div>
          </aside>
        </>
      )}
      {overlays}
    </div>
  );
}
