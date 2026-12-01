import { useEffect, useState, type MouseEvent } from "react";
import { appFor, appName, StaticIdentity, type AppIdentity } from "@open-workspace/client-core/apps";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { Check, Mail, X } from "@open-workspace/client-core/ui/icons";
import type { NotificationView } from "@open-workspace/core/notification";
import { addressOf, mark, readPage, refresh, removeNotifications, setUnread, useVersion } from "./data";

/*
 * The list of a person's notifications, as the bell's panel and the page both show it: who or which app, what
 * happened in the reader's language, how long ago; unread ones marked and in bold. Opening one marks it read and goes
 * where it leads. Each can be marked read or unread, or removed, without leaving the list.
 */

/** The name of the app a notification comes from: the installed app's, or the module's own text for what is no app. */
export function sourceName(app: string, locale: string) {
  const installed = appFor(app);
  if (installed) return appName(installed, locale);
  const known = translate(`notifications.source.${app}`, locale);
  return known === `notifications.source.${app}` ? app : known;
}

const steps: [Intl.RelativeTimeFormatUnit, number][] = [["minute", 60], ["hour", 3600], ["day", 86_400], ["week", 604_800], ["month", 2_629_800], ["year", 31_557_600]];
/** How long ago, in the reader's language: "now", "5 min. ago", "yesterday". */
export function ago(at: number, locale: string, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  if (seconds < 60) return format.format(0, "second");
  let [unit, size] = steps[0];
  for (const step of steps) if (seconds >= step[1]) [unit, size] = step;
  return format.format(-Math.floor(seconds / size), unit);
}

interface ListProps { unreadOnly?: boolean; limit: number; more?: boolean }

export function NotificationList(props: ListProps) {
  const Identity = appFor("agent")?.Identity ?? StaticIdentity;
  return <Identity>{identity => <Rows {...props} identity={identity}/>}</Identity>;
}

function Rows({ unreadOnly = false, limit, more = false, identity }: ListProps & { identity?: AppIdentity }) {
  const t = useT();
  const locale = useLocale();
  const version = useVersion();
  const [entries, setEntries] = useState<NotificationView[]>();
  const [next, setNext] = useState<string>();
  const [failure, setFailure] = useState("");

  useEffect(() => {
    let current = true;
    readPage({ limit, ...(unreadOnly ? { unread: true } : {}) }).then((page) => {
      if (!current) return;
      setEntries(page.notifications);
      setNext(page.next);
      setUnread(page.unread);
      setFailure("");
    }, (error: Error) => { if (current) setFailure(error.message); });
    return () => { current = false; };
  }, [version, unreadOnly, limit, identity?.id, identity?.name]);

  const act = (event: MouseEvent, work: () => Promise<unknown>) => {
    // The list stays open: the bell's panel closes on a click of anything else it holds.
    event.preventDefault();
    event.stopPropagation();
    void work().then(refresh, (error: Error) => setFailure(error.message));
  };
  const loadMore = async () => {
    const page = await readPage({ limit, before: next, ...(unreadOnly ? { unread: true } : {}) });
    setEntries((shown) => [...shown ?? [], ...page.notifications]);
    setNext(page.next);
  };

  if (failure) return <p className="nt-empty" role="alert">{failure}</p>;
  if (!entries) return <p className="nt-empty" role="status">{t("notifications.loading")}</p>;
  if (!entries.length) return <p className="nt-empty">{t(unreadOnly ? "notifications.noneUnread" : "notifications.none")}</p>;
  const AgentMark = appFor("agent")?.Mark;
  return <>
    <ul className="nt-list" aria-label={t("notifications.title")}>
      {entries.map((entry) => <li key={entry.id} className={`nt-item ${entry.readAt === undefined ? "unread" : ""}`}>
        <a href={addressOf(entry)} onClick={() => { if (entry.readAt === undefined) void mark({ ids: [entry.id] }).then(refresh, refresh); }}>
          <span className="nt-mark" aria-hidden>
            {entry.personalAgent && entry.personalAgent.id === identity?.id && AgentMark ? <AgentMark size={40} state={entry.personalAgent.state}/>
              : entry.actor?.picture ? <img src={entry.actor.picture} alt=""/>
              : entry.actor ? <span className="nt-initial">{[...entry.actor.name][0]?.toUpperCase()}</span> : <ProductIcon kind={entry.app} size={40}/>}
          </span>
          <span className="nt-text">
            <span className="nt-title">{entry.title}</span>
            {entry.body && <span className="nt-body">{entry.body}</span>}
            <span className="nt-meta">{entry.personalAgent ? <UserText>{entry.personalAgent.id === identity?.id ? identity.name : entry.personalAgent.name}</UserText> : sourceName(entry.app, locale)} · <time dateTime={new Date(entry.at).toISOString()}>{ago(entry.at, locale)}</time></span>
          </span>
          {entry.readAt === undefined && <span className="nt-dot" role="img" aria-label={t("notifications.unread")}/>}
        </a>
        <span className="nt-actions">
          {entry.readAt === undefined
            ? <button type="button" aria-label={t("notifications.markRead")} title={t("notifications.markRead")} onClick={(event) => act(event, () => mark({ ids: [entry.id] }))}><Check size={20}/></button>
            : <button type="button" aria-label={t("notifications.markUnread")} title={t("notifications.markUnread")} onClick={(event) => act(event, () => mark({ ids: [entry.id], read: false }))}><Mail size={20}/></button>}
          <button type="button" aria-label={t("notifications.remove")} title={t("notifications.remove")} onClick={(event) => act(event, () => removeNotifications([entry.id]))}><X size={20}/></button>
        </span>
      </li>)}
    </ul>
    {more && next && <button type="button" className="nt-more" onClick={() => void loadMore()}>{t("notifications.showMore")}</button>}
  </>;
}
