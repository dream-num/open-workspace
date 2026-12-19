import { Fragment, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { apps, appName, notificationFeeds, type AppManifest, type NotificationStreamProps } from "@open-workspace/client-core/apps";
import { openAttentionDetail } from "@open-workspace/client-core/attention";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { activityCalendar, formatWhen } from "@open-workspace/client-core/model";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Bell, Check, Mail } from "@open-workspace/client-core/ui/icons";
import { matchesNotification, type NotificationView } from "@open-workspace/core/notification";
import { addressOf, documentTarget, mark, readPage, refresh, useVersion } from "./data";
import "./notifications.css";
import "./stream.css";

interface Row { id: string; at: number; unread: boolean; content?: ReactNode; entry?: NotificationView }
const pageSize = 30;

// One buffered page per source keeps a busy room from pushing a quieter app's next item past the cursor.
async function* history(load: NonNullable<NotificationStreamProps["mentions"]>, unread: boolean) {
  let before: number | undefined;
  do {
    const page = await load(before);
    for (const row of page.rows) if (!unread || row.unread) yield row;
    before = page.next;
  } while (before !== undefined);
}

async function* notices(feeds: AppManifest[], mentions: boolean, unread: boolean, since?: number) {
  const sources = feeds.flatMap(feed => feed.notificationFeed!.sources)
    .filter(source => !mentions || !source.category || source.category === "mention")
    .map(source => mentions ? { app: source.app, category: "mention" } : source);
  if (!sources.length) return;
  let before: string | undefined;
  do {
    const page = await readPage({ sources, limit: pageSize, unread, since, before });
    for (const entry of page.notifications) yield { id: entry.id, at: entry.at, unread: entry.readAt === undefined, entry };
    before = page.next;
  } while (before);
}

async function* merge(a: AsyncGenerator<Row>, b?: AsyncGenerator<Row>) {
  let [left, right] = await Promise.all([a.next(), b?.next()]);
  while (!left.done || right && !right.done) {
    if (right && !right.done && (left.done || right.value.at > left.value.at)) {
      yield right.value;
      right = await b!.next();
    } else if (!left.done) {
      yield left.value;
      left = await a.next();
    }
  }
}

function Card({ entry, app, visible, onRead }: {
  entry: NotificationView; app: AppManifest; visible: boolean; onRead: (ids: string[], read: boolean) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const Actions = app.notificationFeed?.Actions;
  const href = addressOf(entry);
  const unread = entry.readAt === undefined;
  return <li className="nt-stream-card" data-notice={entry.id} data-unread={unread}>
    <div className="nt-stream-meta">
      <ProductIcon kind={app.id} size={24}/><strong>{appName(app, locale)}</strong>
      <time dateTime={new Date(entry.at).toISOString()}>{formatWhen(entry.at, locale)}</time>
      <IconButton size="sm" icon={unread ? Check : Mail} label={t(unread ? "notifications.markRead" : "notifications.markUnread")}
        onClick={() => onRead([entry.id], unread)}/>
    </div>
    <a className="nt-stream-link" href={entry.decision ? `#attention-${entry.id}` : href} {...(!entry.decision && documentTarget(entry.link))}
      onClick={event => {
        if (entry.decision) {
          event.preventDefault();
          openAttentionDetail(entry.id);
        }
        if (unread) onRead([entry.id], true);
      }}>
      <strong><UserText>{entry.title}</UserText></strong>
      {entry.body && <span><UserText>{entry.body}</UserText></span>}
    </a>
    {Actions && visible && !entry.requiresDetailReview && <Suspense fallback={<LoadingBar/>}>
      <Actions entry={entry} onRead={() => { if (unread) onRead([entry.id], true); }}/>
    </Suspense>}
  </li>;
}

export default function Stream({ appId, title, mentions, historyApp, emptyHistory, since }: NotificationStreamProps) {
  const session = useSession();
  const t = useT();
  const locale = useLocale();
  const version = useVersion();
  const [source, setSource] = useState("");
  const [unread, setUnread] = useState(false);
  const [failure, setFailure] = useState(false);
  const [rows, setRows] = useState<Row[]>();
  const [retry, setRetry] = useState(0);
  const [more, setMore] = useState<() => void>();
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  const list = useRef<HTMLUListElement>(null);
  const seen = useRef(new Set<string>());
  const feeds = useMemo(() => notificationFeeds(session?.servicesOff), [session?.servicesOff]);
  const filter = appId || source;
  const depth = useRef(pageSize);
  useEffect(() => {
    depth.current = pageSize;
    seen.current.clear();
    setVisible(new Set());
    setRows(undefined);
    list.current?.scrollTo(0, 0);
  }, [filter, unread]);
  useEffect(() => {
    let live = true;
    const selected = filter ? feeds.filter(app => app.id === filter) : feeds;
    const chat = mentions && (!filter || filter === historyApp) ? history(mentions, unread) : undefined;
    const stream = merge(notices(selected, Boolean(mentions), unread, since), chat);
    const result: Row[] = [];
    async function load(size: number) {
      setMore(undefined);
      setFailure(false);
      try {
        let done = false;
        while (live && result.length < size) {
          const next = await stream.next();
          if (next.done) { done = true; break; }
          result.push(next.value);
        }
        if (!live) return;
        depth.current = size;
        setRows([...result]);
        if (!done) setMore(() => () => void load(size + pageSize));
      } catch {
        if (live) setFailure(true);
      }
    }
    void load(depth.current);
    return () => { live = false; void stream.return(undefined); };
  }, [feeds, filter, unread, mentions, historyApp, since, version, retry]);
  function onRead(ids: string[], read: boolean) {
    for (const id of ids) seen.current.add(id);
    void mark({ ids, read }).then(refresh, () => {
      for (const id of ids) seen.current.delete(id);
      setFailure(true);
    });
  }
  useEffect(() => {
    const root = list.current;
    if (!root || !rows?.length) return;
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout>;
    const observer = new IntersectionObserver(entries => {
      const active: string[] = [];
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        const id = node.dataset.notice!;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          active.push(id);
          if (appId && !since && !unread && node.dataset.unread === "true" && !seen.current.has(id)) pending.add(id);
        } else pending.delete(id);
      }
      if (active.length) setVisible(previous => active.every(id => previous.has(id)) ? previous : new Set([...previous, ...active]));
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (pending.size && document.visibilityState === "visible") onRead([...pending], true);
        pending.clear();
      }, 600);
    }, { root, threshold: [0, 0.5] });
    function observe() {
      observer.disconnect();
      pending.clear();
      clearTimeout(timer);
      if (document.visibilityState === "visible") root?.querySelectorAll("[data-notice]").forEach(node => observer.observe(node));
    }
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => {
      document.removeEventListener("visibilitychange", observe);
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [rows, appId, since, unread]);
  const calendar = activityCalendar();
  const section = (at: number) => at >= calendar.daysAgo(0) ? "workspace.section.today"
    : at >= calendar.daysAgo(1) ? "workspace.section.yesterday" : "workspace.section.earlier";
  return <section className="nt-stream" aria-label={title}>
    <header>
      <h1>{title}</h1>
      <div className="nt-filter" role="group" aria-label={t("notifications.show")}>
        <button type="button" aria-pressed={!unread} onClick={() => setUnread(false)}>{t("notifications.all")}</button>
        <button type="button" aria-pressed={unread} onClick={() => setUnread(true)}>{t("notifications.unread")}</button>
      </div>
      {mentions && <SelectControl className="nt-kind-select" aria-label={t("notifications.allApps")} value={source} onChange={event => setSource(event.target.value)}>
        <option value="">{t("notifications.allApps")}</option>
        {apps().filter(app => app.id === historyApp || feeds.some(feed => feed.id === app.id)).map(app =>
          <option key={app.id} value={app.id}>{appName(app, locale)}</option>)}
      </SelectControl>}
    </header>
    {failure && <p role="alert">{t("notifications.feedError")} <button type="button" className="nt-text-button" onClick={() => setRetry(n => n + 1)}>{t("notifications.admin.retry")}</button></p>}
    {!failure && !rows && <LoadingBar placement="list" label={t("notifications.loading")}/>}
    {!failure && rows?.length === 0 && (!unread && !filter && emptyHistory
      ? emptyHistory : <p className="nt-empty"><Bell size={48}/>{t(unread ? "notifications.noneUnread" : "notifications.none")}</p>)}
    <ul ref={list}>
      {rows?.map((row, index) => {
        const { entry } = row;
        const app = entry && feeds.find(feed => feed.notificationFeed.sources.some(source => matchesNotification(source, entry)));
        return <Fragment key={(entry ? "n" : "m") + row.id}>
          {(!index || section(rows[index - 1].at) !== section(row.at)) && <li className="nt-stream-day">{t(section(row.at))}</li>}
          {entry && app ? <Card entry={entry} app={app} visible={visible.has(row.id)} onRead={onRead}/> : row.content}
        </Fragment>;
      })}
      {more && <li><button type="button" className="nt-text-button" onClick={more}>{t("notifications.showMore")}</button></li>}
    </ul>
  </section>;
}
