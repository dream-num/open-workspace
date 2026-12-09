import { useEffect, useState, type MouseEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { appFor, appName, StaticIdentity, type AppIdentity } from "@open-workspace/client-core/apps";
import { openAttentionDetail } from "@open-workspace/client-core/attention";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { Check, Mail, X } from "@open-workspace/client-core/ui/icons";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { addressOf, dismissAttention, listAttention, mark, refresh, removeNotifications, setUnread, useVersion } from "./data";

/*
 * The priority-ordered list of a person's notifications and attention items (K.2): P0 to P3 then newest time.
 * Opening a decision item opens the shared Detail Panel without leaving the current page; opening a plain notice
 * marks it read and navigates where it leads.
 */

export type AttentionFilterStatus = "todo" | "done" | "all";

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

interface ListProps {
  unreadOnly?: boolean;
  status?: AttentionFilterStatus;
  kind?: string;
  limit: number;
  more?: boolean;
}

export function NotificationList(props: ListProps) {
  const Identity = appFor("agent")?.Identity ?? StaticIdentity;
  return <Identity>{identity => <Rows {...props} identity={identity}/>}</Identity>;
}

function Rows({ unreadOnly = false, status, kind, limit, more = false, identity }: ListProps & { identity?: AppIdentity }) {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const version = useVersion();
  const [entries, setEntries] = useState<AttentionItemView[]>();
  const [next, setNext] = useState<string>();
  const [failure, setFailure] = useState("");
  const effectiveStatus: AttentionFilterStatus = status ?? "all";

  useEffect(() => {
    let current = true;
    listAttention({ limit, status: effectiveStatus, ...(kind ? { kind } : {}) }).then((page) => {
      if (!current) return;
      const shown = unreadOnly ? page.items.filter((entry) => entry.readAt === undefined) : page.items;
      setEntries(shown);
      setNext(page.next);
      setUnread(page.unread);
      setFailure("");
    }, (error: Error) => { if (current) setFailure(error.message); });
    return () => { current = false; };
  }, [version, unreadOnly, effectiveStatus, kind, limit, identity?.id, identity?.name]);

  const act = (event: MouseEvent, work: () => Promise<unknown>) => {
    // The list stays open: the bell's panel closes on a click of anything else it holds.
    event.preventDefault();
    event.stopPropagation();
    void work().then(refresh, (error: Error) => setFailure(error.message));
  };
  const loadMore = async () => {
    const page = await listAttention({ limit, before: next, status: effectiveStatus, ...(kind ? { kind } : {}) });
    const added = unreadOnly ? page.items.filter((entry) => entry.readAt === undefined) : page.items;
    setEntries((shown) => [...shown ?? [], ...added]);
    setNext(page.next);
  };

  if (failure) return <p className="nt-empty" role="alert">{failure}</p>;
  if (!entries) return <p className="nt-empty" role="status">{t("notifications.loading")}</p>;
  if (!entries.length) return <p className="nt-empty">{t(unreadOnly || effectiveStatus === "todo" ? "notifications.noneUnread" : "notifications.none")}</p>;
  const sessionUser = session?.principal?.user;
  const sessionOwner: AgentOwnerBadge | undefined = sessionUser
    ? { kind: "person", id: sessionUser.id, name: sessionUser.name, ...(sessionUser.picture ? { picture: sessionUser.picture } : {}) }
    : undefined;
  return <>
    <ul className="nt-list" aria-label={t("notifications.title")}>
      {entries.map((entry) => {
        const isTodo = entry.state === "new" || entry.state === "presented" || entry.state === "seen" || entry.state === "snoozed";
        return <li key={entry.id} className={`nt-item ${entry.readAt === undefined ? "unread" : ""}`} data-level={entry.level} data-state={entry.state} data-decision={entry.decision ? "true" : "false"}>
          <a
            href={entry.decision ? `#attention-${encodeURIComponent(entry.id)}` : addressOf(entry)}
            onClick={(event) => {
              if (entry.decision) {
                event.preventDefault();
                openAttentionDetail(entry.id);
              } else if (entry.readAt === undefined) {
                void mark({ ids: [entry.id] }).then(refresh, refresh);
              }
            }}
          >
            <span className="nt-mark" aria-hidden>
              {entry.personalAgent ? (
                <AgentAvatar
                  agentId={entry.personalAgent.id}
                  agentName={entry.personalAgent.id === identity?.id && identity?.name ? identity.name : entry.personalAgent.name}
                  face={entry.personalAgent.face}
                  state={entry.personalAgent.state}
                  size={40}
                  owner={entry.personalAgent.owner ?? sessionOwner}
                />
              ) : entry.actor?.picture ? <img src={entry.actor.picture} alt=""/>
                : entry.actor ? <span className="nt-initial">{[...entry.actor.name][0]?.toUpperCase()}</span> : <ProductIcon kind={entry.app} size={40}/>}
            </span>
            <span className="nt-text">
              <span className="nt-title-row">
                <span className={`nt-level nt-level-${entry.level.toLowerCase()}`}>{entry.level}</span>
                <span className="nt-title">{entry.title}</span>
              </span>
              {entry.body && <span className="nt-body">{entry.body}</span>}
              <span className="nt-meta">
                {entry.personalAgent ? <UserText>{entry.personalAgent.id === identity?.id ? identity.name : entry.personalAgent.name}</UserText> : sourceName(entry.app, locale)}
                {" · "}
                <time dateTime={new Date(entry.at).toISOString()}>{ago(entry.at, locale)}</time>
                {entry.onBehalfOfUserName && <> · <span className="nt-state-pill">{t("notifications.attention.onBehalfOf", { name: entry.onBehalfOfUserName })}</span></>}
                {!isTodo && <> · <span className="nt-state-pill">{t(`notifications.attention.state.${entry.state}`)}</span></>}
              </span>
            </span>
            {entry.readAt === undefined && <span className="nt-dot" role="img" aria-label={t("notifications.unread")}/>}
          </a>
          <span className="nt-actions">
            {entry.readAt === undefined
              ? <button type="button" aria-label={t("notifications.markRead")} title={t("notifications.markRead")} onClick={(event) => act(event, () => mark({ ids: [entry.id] }))}><Check size={20}/></button>
              : <button type="button" aria-label={t("notifications.markUnread")} title={t("notifications.markUnread")} onClick={(event) => act(event, () => mark({ ids: [entry.id], read: false }))}><Mail size={20}/></button>}
            <button type="button" aria-label={t("notifications.remove")} title={t("notifications.remove")} onClick={(event) => act(event, () => entry.decision ? dismissAttention(entry.id) : removeNotifications([entry.id]))}><X size={20}/></button>
          </span>
        </li>;
      })}
    </ul>
    {more && next && <button type="button" className="nt-more" onClick={() => void loadMore()}>{t("notifications.showMore")}</button>}
  </>;
}
