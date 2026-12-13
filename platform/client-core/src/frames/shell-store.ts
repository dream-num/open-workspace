import { createElement, Fragment, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { PageAccountStatus, PageHelpExtras, PageMode } from "./places.ts";

/*
 * Split static/dynamic external store connecting route-level `<PageSurface>` declarations to the persistent outer
 * `<AppShell>` without React portals and without re-rendering `<AppShell>` or the navigation rail on keystrokes
 * inside `barSearch` (U6, docs/design/interface-packs.md, section 4.2).
 */

export interface ShellMeta {
  mode: Exclude<PageMode, "outside">;
  hasSidebar: boolean;
  appId?: string;
}

export interface ShellContributions {
  barSearch?: ReactNode;
  helpExtras?: PageHelpExtras;
  accountStatus?: PageAccountStatus;
  accountItems?: ReactNode;
  accountOrganization?: boolean;
  title?: ReactNode;
}

export type ShellContributionKey = keyof ShellContributions;

interface SurfaceRegistration {
  token: symbol;
  meta: ShellMeta;
  contributions: ShellContributions;
}

let activeRegistration: SurfaceRegistration | undefined;
let appShellElement: HTMLElement | null = null;

const metaListeners = new Set<() => void>();
const slotListeners = new Map<ShellContributionKey, Set<() => void>>();

const DEFAULT_META: ShellMeta = { mode: "workspace", hasSidebar: false };
let currentMeta: ShellMeta = DEFAULT_META;

const ALL_KEYS: readonly ShellContributionKey[] = [
  "barSearch",
  "helpExtras",
  "accountStatus",
  "accountItems",
  "accountOrganization",
  "title",
];

function notifyMeta() {
  for (const listener of metaListeners) listener();
}

function notifySlot(key: ShellContributionKey) {
  const listeners = slotListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function updateSurfaceRegistration(token: symbol, meta: ShellMeta, contributions: ShellContributions) {
  const prev = activeRegistration;
  activeRegistration = { token, meta, contributions };

  if (
    currentMeta.mode !== meta.mode
    || currentMeta.hasSidebar !== meta.hasSidebar
    || currentMeta.appId !== meta.appId
  ) {
    currentMeta = meta;
    notifyMeta();
  }

  const prevContrib = prev?.contributions;
  for (const key of ALL_KEYS) {
    if (prevContrib?.[key] !== contributions[key]) notifySlot(key);
  }
}

export function clearSurfaceRegistration(token: symbol) {
  if (activeRegistration?.token !== token) return;
  const prev = activeRegistration;
  activeRegistration = undefined;
  if (currentMeta !== DEFAULT_META) {
    currentMeta = DEFAULT_META;
    notifyMeta();
  }
  for (const key of ALL_KEYS) {
    if (prev.contributions[key] !== undefined) notifySlot(key);
  }
}

export function subscribeShellMeta(listener: () => void) {
  metaListeners.add(listener);
  return () => { metaListeners.delete(listener); };
}

export function getShellMeta(): ShellMeta {
  return currentMeta;
}

export function subscribeShellSlot(key: ShellContributionKey, listener: () => void) {
  let set = slotListeners.get(key);
  if (!set) {
    set = new Set();
    slotListeners.set(key, set);
  }
  set.add(listener);
  return () => { set.delete(listener); };
}

export function getShellContribution<K extends ShellContributionKey>(key: K): ShellContributions[K] {
  return activeRegistration?.contributions[key];
}

/** Subscribes to structural shell metadata (`mode`, `hasSidebar`, `appId`), changing only on route/mode switches. */
export function useShellMeta(): ShellMeta {
  return useSyncExternalStore(subscribeShellMeta, getShellMeta, () => DEFAULT_META);
}

/** Subscribes to a single dynamic slot contributed by the active `<PageSurface>`. */
export function useShellContribution<K extends ShellContributionKey>(key: K): ShellContributions[K] {
  return useSyncExternalStore(
    (listener) => subscribeShellSlot(key, listener),
    () => getShellContribution(key),
    () => undefined,
  );
}

/** Renders a single contributed `ReactNode` slot inside the outer `<AppShell>` without re-rendering siblings. */
export function ShellSlot({ name, fallback = null }: { name: "barSearch" | "accountItems" | "title"; fallback?: ReactNode }) {
  const value = useShellContribution(name);
  return createElement(Fragment, null, value ?? fallback);
}

/**
 * Registers the active `<PageSurface>`'s metadata and dynamic slot contributions synchronously before paint.
 * Uses a per-instance symbol token so a departing page's cleanup never wipes a newly mounted page's contributions.
 */
export function useRegisterPageSurface(
  active: boolean,
  meta: ShellMeta,
  contributions: ShellContributions,
) {
  const tokenRef = useRef<symbol | undefined>(undefined);
  const latestRef = useRef({ meta, contributions });
  latestRef.current = { meta, contributions };

  useLayoutEffect(() => {
    if (!active) return;
    const token = Symbol("page-surface");
    tokenRef.current = token;
    updateSurfaceRegistration(token, latestRef.current.meta, latestRef.current.contributions);
    return () => {
      if (tokenRef.current === token) tokenRef.current = undefined;
      clearSurfaceRegistration(token);
    };
  }, [active]);

  useLayoutEffect(() => {
    if (!active || !tokenRef.current) return;
    updateSurfaceRegistration(tokenRef.current, meta, contributions);
  });
}

/** Records the mounted `.ow-app` container element so `PanelHost` scopes dynamic resize variables off `:root`. */
export function setAppShellElement(element: HTMLElement | null) {
  appShellElement = element;
}

/** Returns the mounted `.ow-app` container element, if present. */
export const getAppShellElement = (): HTMLElement | null => appShellElement;

/**
 * Mirrors static outer-frame inset variables (`--ow-frame-start`, `--ow-frame-top`) onto `document.body` so
 * sibling overlays outside `WorkspacePage` (such as `<KeptHost/>` / `MiniCall`) avoid overlapping a persistent rail.
 * Only called when static frame geometry changes (mount / mode / rail collapse), never per animation frame.
 */
export function syncOuterFrameInsets(insets: { start?: string; top?: string }) {
  if (typeof document === "undefined" || !document.body) return;
  if (insets.start !== undefined) document.body.style.setProperty("--ow-frame-start", insets.start);
  else document.body.style.removeProperty("--ow-frame-start");
  if (insets.top !== undefined) document.body.style.setProperty("--ow-frame-top", insets.top);
  else document.body.style.removeProperty("--ow-frame-top");
}
