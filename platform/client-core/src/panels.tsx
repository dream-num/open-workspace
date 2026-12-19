import { Component, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { administers } from "@open-workspace/core/organization";
import { useSession } from "./account";
import { appName, apps, panelLabel, StaticIdentity, turnedOff, type AppManifest } from "./apps";
import { useLocale, useT } from "./i18n";
import { composing } from "./text";
import { X } from "./ui/icons";
import { LoadingBar } from "./ui/LoadingBar";
import { currentPack, loadSkinPart } from "./interface";
import { getAppShellElement } from "./frames/shell-store";
import { registerPanelOpener } from "./surface";

void loadSkinPart("panels");

/** Quick panels available to this person in the current app's header. */
const panelled = (session: ReturnType<typeof useSession>, current: string) => apps().filter((app) => app.panel
  && (!app.panelHosts || app.panelHosts.includes(current)) && app.state !== "planned" && !turnedOff(app, session?.servicesOff)
  && (!app.scope || session?.principal?.scopes.includes(app.scope) || (app.scope === "admin" && administers(session?.principal?.workspace?.role))));

/**
 * One panel open at a time, across the page: a header drawn again for the same app keeps it, and going to another
 * app closes it, as a panel belongs beside the page it was opened on.
 */
let opened: { panel: string; beside: string } | undefined;
const listeners = new Set<(id: string | undefined) => void>();
export function openPanel(id: string | undefined, beside = opened?.beside ?? "") {
  if (id) closePanel();
  opened = id ? { panel: id, beside } : undefined;
  for (const listener of listeners) listener(id);
}

interface PanelBoundaryProps {
  onClose: () => void;
  errorLabel: string;
  retryLabel: string;
  closeLabel: string;
  children: ReactNode;
}
interface PanelBoundaryState {
  failed: boolean;
  attempt: number;
}
/** Isolates lazy chunk or render failures inside a side panel so the main workspace never crashes. */
class PanelErrorBoundary extends Component<PanelBoundaryProps, PanelBoundaryState> {
  state: PanelBoundaryState = { failed: false, attempt: 0 };
  static getDerivedStateFromError(): Partial<PanelBoundaryState> { return { failed: true }; }
  componentDidCatch(error: unknown) { console.error("Side panel error:", error); }
  render() {
    if (this.state.failed) {
      return <div className="side-panel-error" role="alert">
        <p>{this.props.errorLabel}</p>
        <div>
          <button type="button" className="secondary" onClick={() => this.setState((prev) => ({ failed: false, attempt: prev.attempt + 1 }))}>{this.props.retryLabel}</button>
          <button type="button" className="text-button" onClick={this.props.onClose}>{this.props.closeLabel}</button>
        </div>
      </div>;
    }
    return <span key={this.state.attempt} style={{ display: "contents" }}>{this.props.children}</span>;
  }
}

export function AppPanels({ current }: { current: string }) {
  const t = useT();
  const session = useSession();
  const [open, setOpen] = useState(opened?.beside === current ? opened.panel : undefined);
  useEffect(() => {
    if (opened && opened.beside !== current) openPanel(undefined);
    listeners.add(setOpen);
    return () => {
      listeners.delete(setOpen);
      if (opened?.beside === current) openPanel(undefined);
    };
  }, [current]);
  useEffect(() => {
    if (!open) return;
    // Escape pressed while an input method composes discards its candidate, and closes nothing.
    const close = (event: KeyboardEvent) => { if (event.key === "Escape" && !composing(event)) openPanel(undefined); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  const offered = panelled(session, current);
  const products = currentPack()?.icons?.products;
  const shown: AppManifest | undefined = offered.find((app) => app.id === open);
  if (!offered.length) return null;
  return <>
    {offered.map((app) => <button key={app.id} type="button" className={`ow-panel-button ${open === app.id ? "open" : ""}`} aria-label={appName(app)} data-tooltip={appName(app)}
        aria-pressed={open === app.id} aria-controls={open === app.id ? `ow-panel-${app.id}` : undefined}
        onClick={() => openPanel(open === app.id ? undefined : app.id, current)}>{products?.panelSymbols?.[app.id]
          ? <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden><use href={`${products.sprite}#${products.panelSymbols[app.id]}`}/></svg>
          : <app.icon size={24}/>}</button>)}
    {shown?.panel && <aside id={`ow-panel-${shown.id}`} className="ow-panel" aria-label={appName(shown)}>
      <header className="ow-panel-head">
        <h2>{appName(shown)}</h2>
        <button type="button" className="ow-panel-close" aria-label={t("workspace.close")} data-tooltip={t("workspace.close")} onClick={() => openPanel(undefined)}><X size={20}/></button>
      </header>
      <div className="ow-panel-body">
        <PanelErrorBoundary key={shown.id} onClose={() => openPanel(undefined)} errorLabel={t("workspace.panelLoadFailed")} retryLabel={t("workspace.tryAgain")} closeLabel={t("workspace.close")}>
          <Suspense fallback={<LoadingBar label={t("workspace.panelLoading")}/>}>
            <shown.panel current={current} onClose={() => openPanel(undefined)}/>
          </Suspense>
        </PanelErrorBoundary>
      </div>
    </aside>}
  </>;
}

/*
 * The side panels apps contribute (`AppManifest.sidePanel`): a button for each in the header of every app and editor,
 * beside the apps launcher as Google puts Gemini's, and the one that is open on the right of the page. The page
 * narrows beside it, so nothing of it is covered. Which panel is open stays as the person moves between pages, as
 * Gemini's panel does, and is forgotten when the page is reloaded.
 */

let open: string | undefined;
let loading: string | undefined;
const sideListeners = new Set<() => void>();
function subscribePanel(listener: () => void) {
  sideListeners.add(listener);
  return () => sideListeners.delete(listener);
}
function notifyPanels() {
  for (const listener of sideListeners) listener();
}
const set = (id: string | undefined) => {
  open = id;
  notifyPanels();
};

/** The fallback unmounts on success, cancellation and errors, including when a different panel takes its place. */
function PanelLoading({ id }: { id: string }) {
  const t = useT();
  useLayoutEffect(() => {
    loading = id;
    notifyPanels();
    return () => {
      loading = undefined;
      notifyPanels();
    };
  }, [id]);
  return <div className="side-panel-loading"><LoadingBar label={t("workspace.panelLoading")}/></div>;
}

export const closePanel = () => set(undefined);
export const ensurePanelOpen = (id: string) => { openPanel(undefined); set(id); };
registerPanelOpener(ensurePanelOpen);
export const togglePanel = (id: string) => {
  if (open === id && loading === id) return;
  openPanel(undefined);
  set(open === id ? undefined : id);
};
/** The id of the app whose panel is open. */
export function useOpenPanel() {
  return useSyncExternalStore(subscribePanel, () => open);
}

const PINNED_KEY = "ow.panels.pinned";
let pinnedOverrides: Record<string, boolean> = (() => {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(PINNED_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, boolean> : {};
  } catch { return {}; }
})();
const pinListeners = new Set<() => void>();

/** Whether a side-panel app is currently pinned to the top-right header bar. */
export function isPanelPinned(app: AppManifest): boolean {
  if (app.id in pinnedOverrides) return Boolean(pinnedOverrides[app.id]);
  return app.sidePanel?.defaultPinned !== false;
}

/** Pins or unpins a side-panel app in the top-right header bar, persisted locally. */
export function togglePanelPinned(app: AppManifest) {
  const next = !isPanelPinned(app);
  pinnedOverrides = { ...pinnedOverrides, [app.id]: next };
  try { localStorage.setItem(PINNED_KEY, JSON.stringify(pinnedOverrides)); } catch { /* ignore */ }
  for (const listener of pinListeners) listener();
}

export function usePinnedPanels() {
  return useSyncExternalStore((listener) => { pinListeners.add(listener); return () => pinListeners.delete(listener); }, () => pinnedOverrides);
}

/** The apps with a panel the person's organization has on. */
export function usePanelApps(): AppManifest[] {
  const who = useSession();
  return apps().filter((app) => app.sidePanel && app.state !== "planned" && !turnedOff(app, who?.servicesOff));
}

/** The buttons that open the pinned panels, for a header. */
export function PanelButtons() {
  const locale = useLocale();
  const t = useT();
  const shown = usePanelApps();
  usePinnedPanels();
  const current = useOpenPanel();
  const pending = useSyncExternalStore(subscribePanel, () => loading);
  return <>{shown.filter(isPanelPinned).map((app) => {
    const { icon: Icon, Identity = StaticIdentity, namedLabel } = app.sidePanel!;
    const busy = current === app.id && pending === app.id;
    return <Identity key={app.id}>{identity => {
      const label = identity && namedLabel ? t(namedLabel, { name: identity.name }) : panelLabel(app, locale);
      return <button type="button" className="panel-button" aria-label={label} data-tooltip={label} aria-pressed={current === app.id}
        aria-busy={busy || undefined} aria-disabled={busy || undefined} data-panel={app.id} onClick={() => togglePanel(app.id)}><Icon size={24}/></button>;
    }}</Identity>;
  })}</>;
}

const PANEL_WIDTH_KEY = "ow:side-panel-width";
const PANEL_MIN_WIDTH = 340;
const PANEL_MAX_WIDTH = 760;

function clampPanelWidth(px: number): number {
  const max = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.round(window.innerWidth * 0.72)));
  return Math.min(max, Math.max(PANEL_MIN_WIDTH, Math.round(px)));
}

function readSavedPanelWidth(): number | undefined {
  try {
    const raw = sessionStorage.getItem(PANEL_WIDTH_KEY);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? clampPanelWidth(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes dynamic aside width onto `.ow-app` (never `:root`) so dragging avoids document-wide style recalcs. */
function applyAsideWidth(px: number | undefined) {
  const target = getAppShellElement();
  if (!target) return;
  if (px !== undefined) {
    target.style.setProperty("--ow-aside-width", `${px}px`);
    target.style.setProperty("--side-panel-width", `${px}px`);
  } else {
    target.style.removeProperty("--ow-aside-width");
    target.style.removeProperty("--side-panel-width");
  }
}

/** The open panel, on the right of the page. */
export function PanelHost() {
  const t = useT();
  const current = useOpenPanel();
  const app = usePanelApps().find((entry) => entry.id === current);
  const [width, setWidth] = useState<number | undefined>(() => readSavedPanelWidth());
  const [expanded, setExpanded] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number; rtl: boolean; latestWidth: number; rafId?: number } | undefined>(undefined);
  const toggleExpand = useCallback(() => setExpanded((value) => !value), []);

  useEffect(() => {
    setExpanded(false);
  }, [current, app?.id]);

  useEffect(() => {
    const active = Boolean(app);
    document.body.classList.toggle("panel-open", active);
    const shell = getAppShellElement();
    if (shell) {
      if (active) shell.dataset.asideOpen = "true";
      else delete shell.dataset.asideOpen;
    }
    return () => {
      document.body.classList.remove("panel-open");
      const currentShell = getAppShellElement();
      if (currentShell) delete currentShell.dataset.asideOpen;
    };
  }, [app]);

  useEffect(() => {
    const active = Boolean(app && expanded);
    document.body.classList.toggle("panel-expanded", active);
    const shell = getAppShellElement();
    if (shell) {
      if (active) shell.dataset.asideExpanded = "true";
      else delete shell.dataset.asideExpanded;
    }
    return () => {
      document.body.classList.remove("panel-expanded");
      const currentShell = getAppShellElement();
      if (currentShell) delete currentShell.dataset.asideExpanded;
    };
  }, [app, expanded]);

  useEffect(() => {
    if (app && !expanded && width !== undefined) {
      applyAsideWidth(width);
      return () => { applyAsideWidth(undefined); };
    }
    applyAsideWidth(undefined);
  }, [app, expanded, width]);

  useEffect(() => {
    if (!app || expanded) {
      if (dragRef.current?.rafId !== undefined) cancelAnimationFrame(dragRef.current.rafId);
      dragRef.current = undefined;
      document.body.classList.remove("side-panel-resizing");
    }
    return () => {
      if (dragRef.current?.rafId !== undefined) cancelAnimationFrame(dragRef.current.rafId);
      dragRef.current = undefined;
      document.body.classList.remove("side-panel-resizing");
    };
  }, [app, expanded]);

  useEffect(() => {
    if (!app) return;
    // Escape already handled by an inner widget (such as voice input or a popover) or while an IME composes closes nothing.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !composing(event)) {
        if (expanded) setExpanded(false);
        else closePanel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [app, expanded]);

  if (!app) return null;

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.rafId !== undefined) cancelAnimationFrame(drag.rafId);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const finalWidth = drag.latestWidth;
    dragRef.current = undefined;
    document.body.classList.remove("side-panel-resizing");
    applyAsideWidth(finalWidth);
    setWidth(finalWidth);
    try { sessionStorage.setItem(PANEL_WIDTH_KEY, String(finalWidth)); } catch {}
  };

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startWidth = event.currentTarget.parentElement?.getBoundingClientRect().width ?? width ?? 360;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      rtl: document.documentElement.dir === "rtl",
      latestWidth: startWidth,
    };
    document.body.classList.add("side-panel-resizing");
  };

  const onResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = drag.rtl ? event.clientX - drag.startX : drag.startX - event.clientX;
    drag.latestWidth = clampPanelWidth(drag.startWidth + delta);
    if (drag.rafId !== undefined) return;
    drag.rafId = requestAnimationFrame(() => {
      const currentDrag = dragRef.current;
      if (!currentDrag) return;
      currentDrag.rafId = undefined;
      applyAsideWidth(currentDrag.latestWidth);
    });
  };

  const onResizeDoubleClick = () => {
    setWidth(undefined);
    applyAsideWidth(undefined);
    try { sessionStorage.removeItem(PANEL_WIDTH_KEY); } catch {}
  };

  const { Panel, Identity = StaticIdentity, namedLabel } = app.sidePanel!;
  return <Identity>{identity => <aside className="side-panel" aria-label={identity && namedLabel ? t(namedLabel, { name: identity.name }) : panelLabel(app)} data-panel={app.id} data-panel-expanded={expanded ? "true" : undefined}>
    {!expanded && <div
      className="side-panel-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("workspace.panelResize")}
      onPointerDown={onResizePointerDown}
      onPointerMove={onResizePointerMove}
      onPointerUp={endResize}
      onPointerCancel={endResize}
      onLostPointerCapture={endResize}
      onDoubleClick={onResizeDoubleClick}
    />}
    <PanelErrorBoundary key={app.id} onClose={closePanel} errorLabel={t("workspace.panelLoadFailed")} retryLabel={t("workspace.tryAgain")} closeLabel={t("workspace.close")}>
      <Suspense fallback={<PanelLoading id={app.id}/>}>
        <Panel app={app} close={closePanel} expanded={expanded} toggleExpand={toggleExpand}/>
      </Suspense>
    </PanelErrorBoundary>
  </aside>}</Identity>;
}
