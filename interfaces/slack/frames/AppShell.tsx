import { useCallback, useEffect, useState } from "react";
import { useBrand } from "@open-workspace/client-core/brand";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import type { AppShellProps } from "@open-workspace/client-core/frames/places";
import { setAppShellElement, ShellSlot, syncOuterFrameInsets } from "@open-workspace/client-core/frames/shell-store";
import { useT } from "@open-workspace/client-core/i18n";
import { arrangeNavigation, NAVIGATION_SEPARATOR } from "@open-workspace/client-core/navigation";
import { AppDisplayName, appPath, PopoverPlacement, useOfferedWorkspaceEntries, WorkspaceMark, type LauncherEntry } from "@open-workspace/client-core/shell";
import { File, Menu, SquareSplitHorizontal, X } from "@open-workspace/client-core/ui/icons";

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

function RailItem({ entry, active, onSelect }: { entry: LauncherEntry; active: boolean; onSelect?: () => void }) {
  const app = entry.app;
  if (!app) return null;
  const Icon = app.icon ?? File;
  const label = app.name;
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
      <span className="ow-slack-rail-label"><AppDisplayName app={app}/></span>
    </a>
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
            <a className="ow-slack-bar-home" href="#/" aria-label={brand?.name ?? "Open Workspace"}>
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
          {help}
        </div>
      </header>
      <div className="ow-slack-body">
        {!railHidden && (
          <nav className="ow-app-rail ow-slack-rail" aria-label={t("workspace.interface.workspaceNav")} data-testid="slack-rail">
            <a className="ow-slack-workspace-badge" href="#/" aria-label={brand?.name ?? "Open Workspace"} title={brand?.name ?? "Open Workspace"}>
              {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark size={22}/>}
            </a>
            <div className="ow-slack-rail-items">
              {railEntries.map((entry) => (
                <RailItem key={entry.id} entry={entry} active={entry.app?.id === currentAppId}/>
              ))}
            </div>
            <div className="ow-slack-rail-foot">
              <PopoverPlacement side="right" align="end" offset={21}>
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
              <a className="ow-slack-workspace-badge" href="#/" onClick={() => setDrawerOpen(false)}>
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
              {railEntries.map((entry) => (
                <RailItem
                  key={entry.id}
                  entry={entry}
                  active={entry.app?.id === currentAppId}
                  onSelect={() => setDrawerOpen(false)}
                />
              ))}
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
