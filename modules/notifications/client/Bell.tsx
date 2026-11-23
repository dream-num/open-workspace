import { useEffect, type MouseEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { serverStatus } from "@open-workspace/client-core/server";
import { Popover } from "@open-workspace/client-core/shell";
import { Bell as BellIcon, Settings } from "@open-workspace/client-core/ui/icons";
import { liveTypes, mark, readPage, refresh, showOnDesktop, useUnread } from "./data";
import { NotificationList } from "./List";
import "./notifications.css";

/*
 * The bell in every product's header, before the launcher: how many notifications are unread, and under it the
 * newest ones. It hears of a new one on the live channel (K2), counts again, and shows it on the desktop where the
 * person allowed that in this browser, as Gmail does for new mail. Without a workspace server, or where the
 * organization turned notifications off, there is nothing to tell and no bell.
 */
export default function Bell() {
  const t = useT();
  const unread = useUnread();
  useEffect(() => { void serverStatus().then((status) => { if (status?.ok) void refresh(); }); }, []);
  useLiveEvents(liveTypes, (event) => {
    void refresh();
    if (!event.type.endsWith(".created")) return;
    const id = (event.data as { notification?: string }).notification;
    void readPage({ limit: 5, unread: true }).then((page) => {
      const told = page.notifications.find((entry) => entry.id === id);
      if (told) showOnDesktop(told);
    }, () => undefined);
  }, () => void refresh());
  if (unread === undefined) return null;

  const all = (event: MouseEvent) => {
    event.stopPropagation();
    void mark({ all: true }).then(refresh, refresh);
  };
  const shown = unread > 99 ? "99+" : String(unread);
  return <Popover className="nt-bell" label={unread ? t("notifications.bellUnread", { count: unread }) : t("notifications.title")} offset={8}
    icon={<><BellIcon size={24}/>{unread > 0 && <span className="nt-badge" aria-hidden>{shown}</span>}</>}>
    <div className="nt-panel">
      <div className="nt-head">
        <h2>{t("notifications.title")}</h2>
        <button type="button" className="nt-text-button" disabled={!unread} onClick={all}>{t("notifications.markAllRead")}</button>
        <a className="nt-icon-button" href="#/notifications/settings" aria-label={t("notifications.settings")} title={t("notifications.settings")}><Settings size={20}/></a>
      </div>
      <NotificationList limit={8}/>
      <a className="nt-all" href="#/notifications">{t("notifications.seeAll")}</a>
    </div>
  </Popover>;
}
