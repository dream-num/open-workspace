import { lazy, Suspense, useEffect, useState, type MouseEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { serverStatus } from "@open-workspace/client-core/server";
import { Popover } from "@open-workspace/client-core/shell";
import { ATTENTION_FILTER_KINDS } from "@open-workspace/core/attention";
import { Bell as BellIcon, ChevronRight, Settings } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { getAttentionPreferences, liveTypes, mark, notificationRoute, readPage, refresh, showOnDesktop, useUnread, type AttentionFilterStatus } from "./data";
import { NotificationFilters, NotificationList } from "./List";
import "./notifications.css";

const AttentionCard = lazy(() => import("./AttentionCard"));

/*
 * The bell in every product's header, before the launcher (K2, K3, Part K.2 & K.4): how many notifications are unread,
 * and under it the list with status and kind filters, plus the bottom-right single
 * Attention Card (lazy-loaded, strictly one card at a time). Clicking a decision item opens the shared Detail Panel
 * without leaving the current page.
 */
export default function Bell() {
  const t = useT();
  const unread = useUnread();
  const [status, setStatus] = useState<AttentionFilterStatus>("all");
  const [kind, setKind] = useState("");
  useEffect(() => { void serverStatus().then((status) => { if (status?.ok) void refresh(); }); }, []);
  useLiveEvents(liveTypes, (event) => {
    void refresh();
    if (!event.type.endsWith(".created")) return;
    const id = (event.data as { notification?: string }).notification;
    if (!id) return;
    void Promise.all([
      readPage({ limit: 5, unread: true }),
      getAttentionPreferences().catch(() => undefined),
    ]).then(([page, prefs]) => {
      const told = page.notifications.find((entry) => entry.id === id);
      if (!told) return;
      const isUrgentP0 = told.level === "P0" && !told.popupSuppressed;
      const isChosenKind = Boolean(told.kind && prefs?.desktopKinds?.includes(told.kind));
      if (isUrgentP0 || isChosenKind) void showOnDesktop(told);
    }, () => undefined);
  }, () => void refresh());
  if (unread === undefined) return null;

  const all = (event: MouseEvent) => {
    event.stopPropagation();
    void mark({ all: true }).then(refresh, refresh);
  };
  const shown = unread > 99 ? "99+" : String(unread);
  return <>
    <Popover className="nt-bell" label={unread ? t("notifications.bellUnread", { count: unread }) : t("notifications.title")} offset={8}
      icon={<><BellIcon size={24} filled={unread > 0}/>{unread > 0 && <span className="nt-badge" aria-hidden>{shown}</span>}</>}>
      <div className="nt-panel">
        <div className="nt-head">
          <h2>{t("notifications.title")}</h2>
          {status !== "dismissed" && <button type="button" className="nt-text-button" disabled={!unread} onClick={all}>{unread ? t("notifications.markAllReadCount", { count: unread }) : t("notifications.markAllRead")}</button>}
          <a className="nt-icon-button" href="#/notifications/settings" aria-label={t("notifications.settings")} title={t("notifications.settings")}><Settings size={20}/></a>
        </div>
        <div className="nt-bell-filters" onClick={(event) => event.stopPropagation()}>
          <NotificationFilters status={status} onChange={setStatus}/>
          <SelectControl className="nt-kind-select" aria-label={t("notifications.attention.filterKind")} value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="">{t("notifications.attention.allKinds")}</option>
            {ATTENTION_FILTER_KINDS.map((entry) => <option key={entry.id} value={entry.id}>{t(`notifications.attention.kind.${entry.key}`)}</option>)}
          </SelectControl>
        </div>
        <NotificationList status={status} kind={kind || undefined} limit={10} variant="bell"/>
        <a className="nt-all" href={notificationRoute(status, kind)}>{t("notifications.seeAll")}<ChevronRight size={18} aria-hidden/></a>
      </div>
    </Popover>
    <Suspense fallback={null}><AttentionCard/></Suspense>
  </>;
}
