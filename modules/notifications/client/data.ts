import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { NotificationSource } from "@open-workspace/core/notification";
import { useSyncExternalStore } from "react";
import { attentionText, dismissAttentionSnackbar, openAttentionDetail, showAttentionSnackbar, subscribeAttentionChanged } from "@open-workspace/client-core/attention";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate } from "@open-workspace/client-core/i18n";
import {
  ATTENTION_LIVE_EVENTS,
  safeAttentionHref,
  type AttentionDecidedVia,
  type AttentionItemView,
  type AttentionKindDeclaration,
  type AttentionLevel,
  type AttentionMetricsResponse,
  type AttentionNextCardResponse,
  type AttentionP0CapAlertView,
  type AttentionPreferencesView,
} from "@open-workspace/core/attention";
import { notificationAlert, type CommentNotificationLevel, type DeviceView, type EditNotificationLevel, type NotificationPage, type NotificationPreferences, type NotificationView, type ResourceNotificationSubscription } from "@open-workspace/core/notification";

/*
 * What the bell, bottom-right attention card, and Notifications page share: the calls to the module's capabilities,
 * the same ones programs and the native apps use, and how many notifications are unread, kept in one place so that the
 * bell in the header, the single bottom-right card, and the page never disagree. `version` moves whenever the lists
 * should be read again.
 */

export const readPage = (input: { sources?: NotificationSource[]; since?: number; limit?: number; before?: string; unread?: boolean } = {}) => callCapability<NotificationPage>("notifications.notification.list", input);
export const readCount = () => callCapability<{ unread: number }>("notifications.notification.count");
export const mark = (input: { ids?: string[]; all?: boolean; read?: boolean }) => callCapability<{ changed: string[]; unread: number }>("notifications.notification.read", input);
export const sendTest = () => callCapability<{ notification: string }>("notifications.notification.test");
export const readPreferences = () => callCapability<NotificationPreferences>("notifications.preference.get");
export const prefer = (input: { app: string; inApp?: boolean; push?: boolean }) => callCapability<NotificationPreferences>("notifications.preference.update", input);
export const readFileSubscriptions = () => callCapability<{ subscriptions: ResourceNotificationSubscription[] }>("notifications.subscription.list", { resourceType: FILE_RESOURCE_TYPE });
export const setFileSubscription = (input: { resourceId: string; comments?: CommentNotificationLevel; edits?: EditNotificationLevel }) =>
  callCapability<ResourceNotificationSubscription>("notifications.subscription.set", { resourceType: FILE_RESOURCE_TYPE, ...input });
export const readDevices = () => callCapability<DeviceView[]>("notifications.device.list");
export const revokeDevice = (device: string) => callCapability<DeviceView>("notifications.device.revoke", { device });

// Part K Attention API wrappers.
export type AttentionFilterStatus = "all" | "unread" | "todo" | "done" | "dismissed";

export function notificationRoute(status: AttentionFilterStatus, kind: string) {
  const params = new URLSearchParams();
  if (status !== "all") params.set("status", status);
  if (kind) params.set("kind", kind);
  return params.size ? `#/notifications?${params}` : "#/notifications";
}

export const listAttention = (input: { status?: AttentionFilterStatus; kind?: string; level?: AttentionLevel; limit?: number; before?: string } = {}) =>
  callCapability<{ items: AttentionItemView[]; unread: number; next?: string }>("notifications.attention.list", input);
export const nextAttentionCard = () => callCapability<AttentionNextCardResponse>("notifications.attention.nextcard", {});
export const presentAttention = (id: string) => callCapability<AttentionItemView>("notifications.attention.present", { id });
export const collapseAttention = (id: string) => callCapability<AttentionItemView>("notifications.attention.collapse", { id });
export const actAttention = (input: { id: string; actionId: string; via: AttentionDecidedVia; note?: string; delegateUserId?: string }) =>
  callCapability<{ item: AttentionItemView; result?: unknown }>("notifications.attention.act", input);
export const snoozeAttention = (id: string, until: number) => callCapability<AttentionItemView>("notifications.attention.snooze", { id, until });
let undoDismissalId: string | undefined;

export async function dismissAttention(id: string) {
  await callCapability("notifications.attention.dismiss", { id });
  undoDismissalId = id;
  showAttentionSnackbar({
    text: translate("notifications.dismissed"),
    onUndo: async () => {
      undoDismissalId = undefined;
      try {
        await restoreAttention(id);
        await refresh();
      } catch {
        showAttentionSnackbar({ text: translate("notifications.restoreFailed") });
      }
    },
  });
}

export async function restoreAttention(id: string) {
  await callCapability("notifications.attention.restore", { id });
  // Restoring an older row must not cancel Undo for a more recent dismissal.
  if (undoDismissalId === id) {
    undoDismissalId = undefined;
    dismissAttentionSnackbar();
  }
}
export const muteAttentionKind = (kind: string, itemId?: string) =>
  callCapability<AttentionPreferencesView>("notifications.attention.mutekind", { kind, ...(itemId ? { itemId } : {}) });
export const getAttentionPreferences = () => callCapability<AttentionPreferencesView>("notifications.attention.preferences.get", {});
export const updateAttentionPreferences = (patch: Partial<{
  allowP0OutsideHours: boolean;
  cardCollapseSeconds: number;
  desktopKinds: string[];
  digestTimes: string[];
  digestMail: boolean;
  mutedKinds: string[];
  delegateUserId: string | null;
}>) => callCapability<AttentionPreferencesView>("notifications.attention.preferences.update", patch);
export const buildAttentionDigest = () => callCapability<{ digestId?: string; itemCount: number; mailed: boolean }>("notifications.attention.digest", {});
export const listAttentionKinds = () => callCapability<{ kinds: AttentionKindDeclaration[] }>("notifications.attention.kinds", {});
export const getAttentionMetrics = (input: { from?: number; to?: number; departmentId?: string; kind?: string } = {}) =>
  callCapability<AttentionMetricsResponse>("notifications.attention.metrics", input);
export const listP0CapAlerts = (input: { unacknowledgedOnly?: boolean; limit?: number } = {}) =>
  callCapability<AttentionP0CapAlertView[]>("notifications.attention.capalerts", input);
export const ackP0CapAlert = (id: string) => callCapability<AttentionP0CapAlertView>("notifications.attention.capalert.ack", { id });
export const sweepAttention = () => callCapability<{ repushed: number; escalatedToDelegate: number; wokenFromSnooze: number; expired: number }>("notifications.attention.sweep", {});

/** The events of a person's own notifications and unified attention items, as the live channel carries them (K2, Part K). */
export const liveTypes = [
  ...["created", "read"].map((what) => `notifications.notification.${what}`),
  ...ATTENTION_LIVE_EVENTS,
];

interface State { unread?: number; version: number }
let state: State = { version: 0 };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => { state = { ...state, ...next }; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** How many are unread, or `undefined` until the server has said, and where there is no server to say. */
export const useUnread = () => useSyncExternalStore(subscribe, () => state.unread);
/** Moves when what the lists show changed elsewhere: on another device, in the Detail Panel, or by a new notification. */
export const useVersion = () => useSyncExternalStore(subscribe, () => state.version);
export const setUnread = (unread: number | undefined) => { if (unread !== state.unread) set({ unread }); };
/** Asks the server again how many are unread, and has every list and card read again. */
export async function refresh() {
  try { set({ unread: (await readCount()).unread, version: state.version + 1 }); } catch { set({ unread: undefined }); }
}

// Keep Bell & bottom-right Card immediately synced whenever an action is taken in the shared Detail Panel.
subscribeAttentionChanged(() => { void refresh(); });

const DESKTOP = "open-workspace.notifications.desktop";
export type DesktopState = "unsupported" | "blocked" | "ask" | "on" | "off";
/** Whether the browser shows notifications on the desktop: its permission, and the person's own switch in this browser. */
export function desktopState(): DesktopState {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "ask";
  return localStorage.getItem(DESKTOP) === "off" ? "off" : "on";
}
/** Turns them on, asking the browser first when it has not been asked, or off. Answers the state afterwards. */
export async function setDesktop(on: boolean): Promise<DesktopState> {
  if (typeof Notification === "undefined") return "unsupported";
  if (on && Notification.permission === "default") await Notification.requestPermission();
  if (Notification.permission === "granted") localStorage.setItem(DESKTOP, on ? "on" : "off");
  return desktopState();
}

export function documentTarget(link?: string) {
  return link && /^\/(?:d\/|#\/file\/)/.test(link) ? { target: "_blank", rel: "noopener noreferrer" } : {};
}

/** Where a notification leads in this page, sanitized to disallow unsafe schemes. */
export const addressOf = (notification: Pick<NotificationView, "link">) => safeAttentionHref(notification.link) ?? "/#/notifications";

const desktopNotified = new Set<string>();

/** Shows a notification on the desktop when allowed in this browser, deduplicated across live delivery and card refreshes. */
export async function showOnDesktop(notification: Pick<NotificationView, "id" | "title" | "body" | "link" | "personalAgent"> & Partial<Pick<AttentionItemView, "kind" | "facts" | "decision">>) {
  if (desktopState() !== "on") return;
  if (desktopNotified.has(notification.id)) return;
  if (desktopNotified.size > 500) desktopNotified.clear();
  desktopNotified.add(notification.id);
  let icon: string | undefined;
  if (notification.personalAgent) {
    const face = await callCapability<{ svg: string }>("copilot.agent.face", { face: notification.personalAgent.face, state: notification.personalAgent.state, size: 96 }).catch(() => undefined);
    if (face?.svg) icon = URL.createObjectURL(new Blob([face.svg], { type: "image/svg+xml" }));
  }
  const { title, body } = notificationAlert({
    ...notification,
    title: attentionText(translate, notification, notification.title),
    body: notification.body && attentionText(translate, notification, notification.body),
  });
  const shown = new Notification(title, { body, icon, tag: notification.id });
  // The browser reads the local image asynchronously. Release it after display, even if the platform reports no event.
  if (icon) {
    const url = icon;
    const release = () => URL.revokeObjectURL(url);
    const timeout = window.setTimeout(release, 60_000);
    shown.onshow = shown.onerror = () => { window.clearTimeout(timeout); release(); };
  }
  shown.onclick = () => {
    window.focus();
    shown.close();
    if (notification.decision) {
      openAttentionDetail(notification.id);
      return;
    }
    void mark({ ids: [notification.id] }).then(refresh, refresh);
    const href = addressOf(notification);
    if (documentTarget(href).target) window.open(href, "_blank", "noopener,noreferrer");
    else window.location.assign(href);
  };
}
