import { useEffect, useState } from "react";
import { appName, notificationFeeds, notificationStream, type AppManifest } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { ChevronDown, ChevronRight } from "@open-workspace/client-core/ui/icons";
import { ATTENTION_LIVE_EVENTS } from "@open-workspace/core/attention";
import { matchesNotification, type NotificationBucket } from "@open-workspace/core/notification";

export const notificationEvent = (event: "created" | "read") => `notifications.notification.${event}`;

export function useInbox(off: readonly string[] | undefined, scope?: string) {
  const provider = notificationStream(off);
  const feeds = notificationFeeds(off);
  const [counts, setCounts] = useState<{ scope: string; sources: NotificationBucket[] }>();
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(n => n + 1);
  useLiveEvents(provider ? [notificationEvent("created"), notificationEvent("read"), ...ATTENTION_LIVE_EVENTS] : [], reload, reload);
  useEffect(() => {
    if (!provider || !scope) return;
    let live = true;
    const timer = setTimeout(() => {
      void callCapability<{ sources: NotificationBucket[] }>("notifications.notification.count", { bySource: true })
        .then(({ sources }) => { if (live) setCounts({ scope, sources }); }, () => { if (live) setCounts(undefined); });
    }, 100);
    return () => { live = false; clearTimeout(timer); };
  }, [provider, scope, revision]);
  const buckets = counts && counts.scope === scope ? counts.sources : [];
  const count = (app: AppManifest, mentions = false) => buckets.reduce((sum, bucket) => {
    if (mentions && bucket.category !== "mention") return sum;
    return app.notificationFeed?.sources.some(source => matchesNotification(source, bucket)) ? sum + bucket.unread : sum;
  }, 0);
  return { feeds, count, Stream: provider, mentions: feeds.reduce((n, feed) => n + count(feed, true), 0) };
}

export function InboxSection({ inbox, current }: { inbox: ReturnType<typeof useInbox>; current?: string }) {
  const t = useT();
  const locale = useLocale();
  const [collapsed, setCollapsed] = useState(false);
  if (!inbox.feeds.length) return null;
  const Arrow = collapsed ? ChevronRight : ChevronDown;
  return <section className="ch-section" data-section="apps" aria-label={t("chat.apps")}>
    <div className="ch-section-head"><h2 className="ch-section-heading">
      <button type="button" className="ch-section-toggle" aria-expanded={!collapsed}
        aria-label={t(collapsed ? "chat.apps.expand" : "chat.apps.collapse")} onClick={() => setCollapsed(!collapsed)}>
        <Arrow size={16}/><span className="ch-section-title">{t("chat.apps")}</span>
      </button>
    </h2></div>
    {!collapsed && <div className="ch-section-list">{inbox.feeds.map(app => {
      const count = inbox.count(app);
      return <a key={app.id} className={count ? "ch-nav-item unread" : "ch-nav-item"}
        href={`#/chat/apps/${app.id}`} aria-current={current === app.id ? "page" : undefined}>
        <ProductIcon kind={app.id} size={20}/><span className="ch-nav-name">{appName(app, locale)}</span>
        {count > 0 && <span className="ch-badge" aria-label={t("chat.unreadCount", { count })}>{count}</span>}
      </a>;
    })}</div>}
  </section>;
}
