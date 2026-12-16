import { useState, type MouseEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { ATTENTION_FILTER_KINDS } from "@open-workspace/core/attention";
import { Bell as BellIcon, ChevronRight, Settings } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { mark, notificationRoute, refresh, useUnread, type AttentionFilterStatus } from "./data";
import { NotificationFilters, NotificationList } from "./List";
import "./notifications.css";

export default function Bell() {
  const t = useT();
  const unread = useUnread();
  const [status, setStatus] = useState<AttentionFilterStatus>("all");
  const [kind, setKind] = useState("");
  if (unread === undefined) return null;

  const all = (event: MouseEvent) => {
    event.stopPropagation();
    void mark({ all: true }).then(refresh, refresh);
  };
  const shown = unread > 99 ? "99+" : String(unread);
  return <Popover className="nt-bell" label={unread ? t("notifications.bellUnread", { count: unread }) : t("notifications.title")} offset={8}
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
  </Popover>;
}
