import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { appName, type AppManifest } from "@open-workspace/client-core/apps";
import { useBrand } from "@open-workspace/client-core/brand";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import type { AppShellProps } from "@open-workspace/client-core/frames/places";
import { setAppShellElement, ShellSlot, syncOuterFrameInsets } from "@open-workspace/client-core/frames/shell-store";
import { CompactNavigation } from "@open-workspace/client-core/interface";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useT } from "@open-workspace/client-core/i18n";
import {
  appPath,
  Modal,
  PopoverPlacement,
  ProductIcon,
  useOfferedWorkspaceEntries,
  useRailPinActions,
  useRailRecentItems,
  WorkspaceMark,
  type LauncherEntry,
} from "@open-workspace/client-core/shell";
import {
  AtSign,
  Building,
  CalendarDays,
  ClipboardList,
  File,
  FileText,
  FolderClosed,
  LayoutGrid,
  ListChecks,
  MessageSquare,
  PinOff,
  Presentation,
  SquareSplitHorizontal,
  Star,
  Table,
  X,
} from "@open-workspace/client-core/ui/icons";

const narrow = typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)") : undefined;
function subscribeWidth(listener: () => void) {
  narrow?.addEventListener("change", listener);
  return () => narrow?.removeEventListener("change", listener);
}

const FILE_RAIL_COLLAPSED_KEY = "ow.slack.fileRailCollapsed";
const FLYOUT_OPEN_DELAY_MS = 130;
const FLYOUT_CLOSE_DELAY_MS = 180;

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

function RailItem({
  entry,
  active,
  onSelect,
  onHoverStart,
  onHoverEnd,
  onContextOpen,
}: {
  entry: LauncherEntry;
  active: boolean;
  onSelect?: () => void;
  onHoverStart?: (entry: LauncherEntry, anchor: HTMLElement) => void;
  onHoverEnd?: () => void;
  onContextOpen?: (entry: LauncherEntry, anchor: HTMLElement) => void;
}) {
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
      data-rail-app={app.id}
      onClick={onSelect}
      onMouseEnter={onHoverStart ? (event) => onHoverStart(entry, event.currentTarget) : undefined}
      onMouseLeave={onHoverEnd}
      onContextMenu={onContextOpen ? (event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        onContextOpen(entry, event.currentTarget);
      } : undefined}
    >
      <span className="ow-slack-rail-tile" aria-hidden>
        <Icon size={20} filled={active}/>
      </span>
      <span className="ow-slack-rail-label"><RailLabel app={app}/></span>
    </a>
  );
}

interface QuickAction {
  id: string;
  href: string;
  label: string;
  icon: typeof File;
  productKind?: string;
}

function RailHoverFlyout({
  entry,
  top,
  offered,
  onEnter,
  onLeave,
  onClose,
  onUnpin,
}: {
  entry: LauncherEntry;
  top: number;
  offered: readonly LauncherEntry[];
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  onUnpin: (appId: string) => void;
}) {
  const t = useT();
  const app = entry.app;
  const { items: recentItems, loading: recentLoading } = useRailRecentItems(app?.id ?? null);
  if (!app) return null;

  const byId = new Map(offered.filter((item) => item.app).map((item) => [item.app!.id, item.app!]));
  const name = appName(app);
  const actions: QuickAction[] = [];

  if (app.id === "drive" || app.home) {
    if (byId.has("doc")) actions.push({ id: "doc", href: "#/doc", label: t("workspace.interface.createDoc"), icon: FileText, productKind: "doc" });
    if (byId.has("sheet")) actions.push({ id: "sheet", href: "#/sheet", label: t("workspace.interface.createSheet"), icon: Table, productKind: "sheet" });
    if (byId.has("slide")) actions.push({ id: "slide", href: "#/slide", label: t("workspace.interface.createSlide"), icon: Presentation, productKind: "slide" });
    if (byId.has("forms")) actions.push({ id: "forms", href: "#/forms", label: t("workspace.interface.createForm"), icon: ClipboardList, productKind: "forms" });
    actions.push({ id: "files", href: "#/files", label: t("workspace.interface.createFiles"), icon: FolderClosed, productKind: "drive" });
  } else if (app.id === "chat") {
    actions.push({ id: "chat-home", href: "#/chat", label: t("workspace.interface.chatHome"), icon: MessageSquare });
    actions.push({ id: "chat-mentions", href: "#/chat/mentions", label: t("workspace.interface.chatMentions"), icon: AtSign });
    actions.push({ id: "chat-starred", href: "#/chat/starred", label: t("workspace.interface.chatStarred"), icon: Star });
  } else if (app.id === "calendar") {
    actions.push({ id: "cal-open", href: "#/calendar", label: t("workspace.interface.openApp", { name }), icon: CalendarDays });
    if (byId.has("tasks")) {
      actions.push({ id: "tasks-open", href: "#/tasks", label: t("workspace.interface.openApp", { name: appName(byId.get("tasks")!) }), icon: ListChecks });
    }
  } else {
    actions.push({ id: "open", href: appPath(app), label: t("workspace.interface.openApp", { name }), icon: app.icon ?? File });
  }

  const showRecent = app.id === "drive" || app.home || app.id === "chat";
  const recentLabel = app.id === "chat" ? t("workspace.interface.recentChats") : t("workspace.interface.recentFiles");
  const clampedTop = typeof window !== "undefined"
    ? Math.max(44, Math.min(top, window.innerHeight - (showRecent ? 320 : 180)))
    : top;

  return (
    <div
      className="ow-slack-flyout"
      style={{ top: clampedTop } as CSSProperties}
      role="dialog"
      aria-label={name}
      data-testid={`slack-rail-flyout-${app.id}`}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <div className="ow-slack-flyout-head">
        <ProductIcon kind={app.id} size={20}/>
        <span><RailLabel app={app}/></span>
      </div>

      <div className="ow-slack-flyout-section">
        {(app.id === "drive" || app.home) && (
          <div className="ow-slack-flyout-label">{t("workspace.interface.quickNew")}</div>
        )}
        <div className="ow-slack-flyout-list">
          {actions.map((action) => {
            const ActionIcon = action.icon;
            return (
              <a key={action.id} className="ow-slack-flyout-link" href={action.href} onClick={onClose}>
                {action.productKind
                  ? <ProductIcon kind={action.productKind} size={16}/>
                  : <ActionIcon size={16}/>}
                <span>{action.label}</span>
              </a>
            );
          })}
        </div>
      </div>

      {showRecent && (
        <div className="ow-slack-flyout-section">
          <div className="ow-slack-flyout-label">{recentLabel}</div>
          <div className="ow-slack-flyout-list">
            {recentItems.length > 0 ? recentItems.map((item) => (
              <a key={item.id} className="ow-slack-flyout-link" href={item.href} onClick={onClose}>
                {app.id === "chat"
                  ? <MessageSquare size={16}/>
                  : <ProductIcon kind={item.kind ?? "doc"} size={16}/>}
                <span>{item.title}</span>
              </a>
            )) : recentLoading ? <LoadingBar/> : (
              <span className="ow-slack-flyout-empty">{t("workspace.interface.noRecent")}</span>
            )}
          </div>
        </div>
      )}

      <div className="ow-slack-flyout-foot">
        <button
          type="button"
          className="ow-slack-flyout-unpin"
          data-testid={`rail-flyout-unpin-${app.id}`}
          onClick={() => { onUnpin(app.id); onClose(); }}
        >
          <PinOff size={14}/>
          <span>{t("workspace.interface.unpinFromSidebar")}</span>
        </button>
      </div>
    </div>
  );
}

/**
 * Slack-style persistent outer workspace shell (U9, docs/ui/slack/shell.md):
 * - Full-width 40px top bar hosting the active page's `barSearch`, `panels`, `status`, Admin, and `help`
 * - Persistent 70px left navigation rail with scrollable custom-scrollbar monochrome hubs, contextual hover flyouts
 *   for quick creation & recent items, per-pack DB-persisted Pin/Unpin, and a fixed bottom footer holding ONLY
 *   `apps` (`··· More`) and `account` (Avatar)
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
  account,
  aside,
  overlays,
  children,
}: AppShellProps) {
  const t = useT();
  const brand = useBrand();
  const form = useFormFactor();
  const small = useSyncExternalStore(subscribeWidth, () => narrow?.matches ?? false, () => false);
  const phone = form === "mobile" || small;
  const drawerTitle = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const immersive = mode === "immersive";
  const fileMode = mode === "file";

  const [fileRailCollapsed, setFileRailCollapsed] = useState(readCollapsedPreference);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [flyout, setFlyout] = useState<{ entry: LauncherEntry; top: number } | null>(null);
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);

  const clearFlyoutTimers = useCallback(() => {
    if (openTimerRef.current !== undefined) { window.clearTimeout(openTimerRef.current); openTimerRef.current = undefined; }
    if (closeTimerRef.current !== undefined) { window.clearTimeout(closeTimerRef.current); closeTimerRef.current = undefined; }
  }, []);

  const closeFlyout = useCallback(() => {
    clearFlyoutTimers();
    setFlyout(null);
  }, [clearFlyoutTimers]);

  const scheduleFlyoutOpen = useCallback((entry: LauncherEntry, anchor: HTMLElement) => {
    clearFlyoutTimers();
    const top = anchor.getBoundingClientRect().top;
    // If a flyout is already open, switch immediately between hubs for snappy Slack-like feel.
    if (flyout) {
      setFlyout({ entry, top });
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = undefined;
      setFlyout({ entry, top });
    }, FLYOUT_OPEN_DELAY_MS);
  }, [clearFlyoutTimers, flyout]);

  const openFlyoutNow = useCallback((entry: LauncherEntry, anchor: HTMLElement) => {
    clearFlyoutTimers();
    setFlyout({ entry, top: anchor.getBoundingClientRect().top });
  }, [clearFlyoutTimers]);

  const scheduleFlyoutClose = useCallback(() => {
    if (openTimerRef.current !== undefined) { window.clearTimeout(openTimerRef.current); openTimerRef.current = undefined; }
    if (closeTimerRef.current !== undefined) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      setFlyout(null);
    }, FLYOUT_CLOSE_DELAY_MS);
  }, []);

  useEffect(() => () => clearFlyoutTimers(), [clearFlyoutTimers]);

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
    if (!phone) setDrawerOpen(false);
    else closeFlyout();
  }, [phone, closeFlyout]);

  // The Apps and Account menus navigate inside the persistent shell, including within the same app.
  useEffect(() => {
    if (!drawerOpen) return;
    const close = () => setDrawerOpen(false);
    window.addEventListener("hashchange", close);
    return () => window.removeEventListener("hashchange", close);
  }, [drawerOpen]);

  useEffect(() => {
    if (!flyout) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeFlyout();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flyout, closeFlyout]);

  const offered = useOfferedWorkspaceEntries();
  const rail = useRailPinActions(offered);
  const railEntries = rail.entries;
  const adminApp = offered.find((entry) => entry.id === "app:admin")?.app;
  const homeHref = offered.some((entry) => entry.id === "app:chat") ? "#/chat" : "#/";

  const toggleFileRail = () => {
    closeFlyout();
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
  const brandName = brand?.name ?? brand?.productName ?? t("workspace.brand.name");

  return (
    <div
      ref={ref}
      className="ow-app ow-slack-app"
      data-compact={phone || undefined}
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
              aria-label={t("workspace.interface.workspaceNav")}
              title={t("workspace.interface.workspaceNav")}
              aria-expanded={drawerOpen}
              onClick={event => {
                // Give the modal a return target even when a pointer click leaves focus on the page.
                event.currentTarget.focus({ preventScroll: true });
                setDrawerOpen(open => !open);
              }}
              data-testid="slack-phone-menu"
            >
              <LayoutGrid size={18}/>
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
            <a className="ow-slack-bar-home" href={homeHref} aria-label={brandName}>
              {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark entry={false} size={18}/>}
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
                <Building size={18} filled={currentAppId === "admin"}/>
              </a>
            );
          })()}
          {help}
        </div>
      </header>
      <div className="ow-slack-body">
        {!railHidden && (
          <nav className="ow-app-rail ow-slack-rail" aria-label={t("workspace.interface.workspaceNav")} data-testid="slack-rail">
            <a className="ow-slack-workspace-badge" href={homeHref} aria-label={brandName} title={brandName}>
              {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark entry={false} size={22}/>}
            </a>
            <div className="ow-slack-rail-items" onScroll={closeFlyout}>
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
                    onSelect={closeFlyout}
                    onHoverStart={scheduleFlyoutOpen}
                    onHoverEnd={scheduleFlyoutClose}
                    onContextOpen={openFlyoutNow}
                  />
                );
              })}
            </div>
            <div className="ow-slack-rail-foot" onMouseEnter={closeFlyout} data-testid="slack-rail-foot">
              <PopoverPlacement side="right" align="end" offset={21}>
                {apps}
                {account}
              </PopoverPlacement>
            </div>
          </nav>
        )}
        <div className="ow-slack-stage">
          <div className="ow-app-body ow-slack-main">
            <CompactNavigation.Provider value={phone}>{children}</CompactNavigation.Provider>
          </div>
          {aside}
        </div>
      </div>
      {!railHidden && flyout && (
        <RailHoverFlyout
          entry={flyout.entry}
          top={flyout.top}
          offered={offered}
          onEnter={clearFlyoutTimers}
          onLeave={scheduleFlyoutClose}
          onClose={closeFlyout}
          onUnpin={rail.unpin}
        />
      )}
      {phone && drawerOpen && (
        <Modal className="ow-slack-drawer" labelledBy={drawerTitle} focus={closeButton} onClose={() => setDrawerOpen(false)}>
          <nav aria-label={t("workspace.interface.workspaceNav")} data-testid="slack-phone-drawer">
            <div className="ow-slack-drawer-head">
              <a className="ow-slack-workspace-badge" href={homeHref} aria-label={brandName} onClick={() => setDrawerOpen(false)}>
                {brandMark ? <img src={brandMark} alt=""/> : <WorkspaceMark entry={false} size={20}/>}
              </a>
              <span id={drawerTitle} className="ow-slack-drawer-brand">{brandName}</span>
              <button
                type="button"
                className="ow-slack-bar-btn"
                ref={closeButton}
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
              {apps}
              {account}
            </div>
          </nav>
        </Modal>
      )}
      {overlays}
    </div>
  );
}
