import { useSyncExternalStore, type ReactNode } from "react";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { capabilityLabel, capabilityText } from "./capabilities";

/*
 * Part K (K.4, K.5, K.8): Shared Attention Detail Panel store, snackbar with Undo,
 * and contribution point allowing app modules to render app-specific content inside
 * the shared Detail Panel without leaving the current page.
 */

export interface AttentionSnackbarNotice {
  id: number;
  text: string;
  undoLabel?: string;
  onUndo?: () => Promise<void> | void;
}

export type AttentionDetailRenderer = (item: AttentionItemView) => ReactNode;

// A conversation can make room for the card beside a decision or above its composer.
const cardHosts = new Set<HTMLElement>();
const hostListeners = new Set<() => void>();
export function attentionCardHost(node: HTMLElement | null) {
  if (!node) return;
  cardHosts.add(node);
  for (const listener of hostListeners) listener();
  return () => {
    cardHosts.delete(node);
    for (const listener of hostListeners) listener();
  };
}

// On phones, leave the bottom of the page available for primary actions. A conversation's own host takes priority.
let workspaceHost: HTMLElement | undefined;
export function workspaceAttentionHost(node: HTMLElement | null) {
  if (!node) return;
  workspaceHost = node;
  for (const listener of hostListeners) listener();
  const body = node.parentElement!;
  const observer = new ResizeObserver(() => {
    const height = node.offsetHeight;
    if (height) body.style.setProperty("--ow-frame-height", `calc(100dvh - var(--ow-frame-top, 0px) - ${height}px)`);
    else body.style.removeProperty("--ow-frame-height");
  });
  observer.observe(node);
  return () => {
    observer.disconnect();
    body.style.removeProperty("--ow-frame-height");
    workspaceHost = undefined;
    for (const listener of hostListeners) listener();
  };
}

export function useAttentionCardHost() {
  return useSyncExternalStore(
    listener => { hostListeners.add(listener); return () => { hostListeners.delete(listener); }; },
    () => [...cardHosts].at(-1) ?? workspaceHost,
  );
}

let openDetailId: string | undefined;
const detailListeners = new Set<() => void>();

/** Opens the shared Attention Detail Panel on the right without navigating away from the current page. */
export function openAttentionDetail(id: string): void {
  openDetailId = id;
  for (const listener of detailListeners) listener();
}

/** Closes the shared Attention Detail Panel. */
export function closeAttentionDetail(): void {
  if (openDetailId === undefined) return;
  openDetailId = undefined;
  for (const listener of detailListeners) listener();
}

export function useOpenAttentionDetailId(): string | undefined {
  return useSyncExternalStore(
    (listener) => {
      detailListeners.add(listener);
      return () => { detailListeners.delete(listener); };
    },
    () => openDetailId,
  );
}

/* ---- Local cross-surface sync (Bell <-> Card <-> Detail Panel) ---- */

const changeListeners = new Set<() => void>();

export function notifyAttentionChanged(): void {
  for (const listener of changeListeners) listener();
}

export function subscribeAttentionChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

/* ---- Bottom-centre confirmation snackbar with optional Undo ---- */

let snackbarSeq = 0;
let currentSnackbar: AttentionSnackbarNotice | undefined;
let snackbarTimer: number | undefined;
const snackbarListeners = new Set<() => void>();

function emitSnackbar(): void {
  for (const listener of snackbarListeners) listener();
}

export function dismissAttentionSnackbar(): void {
  if (snackbarTimer !== undefined) {
    window.clearTimeout(snackbarTimer);
    snackbarTimer = undefined;
  }
  if (!currentSnackbar) return;
  currentSnackbar = undefined;
  emitSnackbar();
}

export function showAttentionSnackbar(notice: Omit<AttentionSnackbarNotice, "id">, durationMs = 8000): void {
  if (snackbarTimer !== undefined) {
    window.clearTimeout(snackbarTimer);
    snackbarTimer = undefined;
  }
  currentSnackbar = { ...notice, id: ++snackbarSeq };
  emitSnackbar();
  if (typeof window !== "undefined") {
    snackbarTimer = window.setTimeout(() => {
      snackbarTimer = undefined;
      currentSnackbar = undefined;
      emitSnackbar();
    }, durationMs);
  }
}

export function useAttentionSnackbar(): AttentionSnackbarNotice | undefined {
  return useSyncExternalStore(
    (listener) => {
      snackbarListeners.add(listener);
      return () => { snackbarListeners.delete(listener); };
    },
    () => currentSnackbar,
  );
}

/* ---- Contribution point for app-specific Detail Panel content (K.5, K.8) ---- */

const detailRenderers = new Map<string, AttentionDetailRenderer>();

/** Registers an app-specific renderer for an exact attention kind id or prefix (e.g. `"copilot."`). */
export function registerAttentionDetailRenderer(kindOrPrefix: string, renderer: AttentionDetailRenderer): () => void {
  detailRenderers.set(kindOrPrefix, renderer);
  return () => {
    if (detailRenderers.get(kindOrPrefix) === renderer) detailRenderers.delete(kindOrPrefix);
  };
}

/** Finds the most specific registered renderer for an attention item, if any. */
export function findAttentionDetailRenderer(item: AttentionItemView): AttentionDetailRenderer | undefined {
  const exact = detailRenderers.get(item.kind);
  if (exact) return exact;
  for (const [prefix, renderer] of detailRenderers) {
    if (prefix.endsWith(".") && item.kind.startsWith(prefix)) return renderer;
  }
  return undefined;
}

/** Modules can declare additional kinds with a description before a translation is installed. */
export function attentionKindName(t: (id: string) => string, id: string, description?: string): string {
  const key = `workspace.attention.kindName.${id}`;
  const label = t(key);
  if (label !== key) return label;
  return description && description !== id ? description : t("workspace.attention.notification");
}

/** Private agent messages use the general notice delivery policy, including on older servers. */
export function attentionSource(t: (id: string) => string, item: AttentionItemView) {
  if (item.personalAgent && item.app === "copilot" && item.category === "message") return t("workspace.attention.privateAgent");
  return attentionKindName(t, item.kind);
}

/** Older records sometimes carry the kind or the proposed action in place of a sentence. */
export function attentionText(t: (id: string) => string, item: Partial<Pick<AttentionItemView, "kind" | "facts">>, text: string) {
  if (item.kind === text) return attentionKindName(t, text);
  if (item.facts?.capability === text) return capabilityLabel(t, text);
  const lines = item.facts?.summaryLines;
  if (lines?.length && lines.join(" · ") === text) return lines.map(line => attentionDefaultText(t, line)).join(" · ");
  if (text.startsWith("Action: ")) return attentionDefaultText(t, text);
  return capabilityText(t, text);
}

/** These exact defaults are also present in older stored notifications. Preserve custom labels and summaries. */
const attentionDefaults: Record<string, string> = {
  "Action: drive.file.update": "updateFile",
  "Action: approvals.request.decide": "decideApproval",
  Approve: "approve", Decline: "decline", Confirm: "confirm", Discard: "discard", "Open request": "openRequest",
  "Compare changes": "compareChanges",
  "Open document": "openDocument",
  "Open decision": "openDecision",
  "Pending changes": "pendingChanges",
  "Approve or decline this pending request.": "requestEffect",
  "Can be undone in one step after confirmation.": "undoConfirmed",
  "Use Undo if this confirmed change should be reverted.": "undoChange",
  "This action cannot be undone.": "noUndo",
  "Cannot be undone once approved.": "noUndoApproved",
  "Cannot be undone once confirmed.": "noUndoConfirmed",
  "Confirmed document changes can be undone in one step.": "undoDocument",
  "Decided decisions can be reopened if conditions change.": "reopenDecision",
  "Expired drafts cannot be restored; ask the agent to generate a fresh draft if needed.": "expiredDraft",
  "Cannot be undone once confirmed": "noUndoConfirmed",
};
export function attentionDefaultText(t: (id: string) => string, text: string): string {
  const key = Object.hasOwn(attentionDefaults, text) ? attentionDefaults[text] : undefined;
  if (key) return t(`workspace.attention.defaultText.${key}`);
  const action = /^Action: ([\w-]+(?:\.[\w-]+)+)$/.exec(text);
  return action ? capabilityLabel(t, action[1]) : capabilityText(t, text);
}
