import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { Fragment, useEffect, useRef, useState, type MouseEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { appFor, appName, StaticIdentity, type AppIdentity } from "@open-workspace/client-core/apps";
import { attentionText, openAttentionDetail } from "@open-workspace/client-core/attention";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { activityCalendar, displayDateFormatter } from "@open-workspace/client-core/model";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Bell, Check, ChevronDown, Mail, Undo2, X } from "@open-workspace/client-core/ui/icons";
import type { AgentOwnerBadge } from "@open-workspace/core/agent-face";
import { isAttentionTodo } from "@open-workspace/core/attention";
import type { AttentionItemView } from "@open-workspace/core/attention";
import { addressOf, documentTarget, dismissAttention, listAttention, mark, refresh, restoreAttention, setUnread, useVersion, type AttentionFilterStatus } from "./data";

/*
 * Notifications are newest first. The to-do queue groups them by priority (K.2).
 * Opening a decision item opens the shared Detail Panel without leaving the current page; opening a plain notice
 * marks it read and navigates where it leads.
 */

export function NotificationFilters({ status, onChange }: {
  status: AttentionFilterStatus;
  onChange: (status: AttentionFilterStatus) => void;
}) {
  const t = useT();
  return <div className="nt-filter" role="group" aria-label={t("notifications.show")}>
    <button type="button" aria-pressed={status === "all"} onClick={() => onChange("all")}>{t("notifications.all")}</button>
    <button type="button" aria-pressed={status === "unread"} onClick={() => onChange("unread")}>{t("notifications.unreadOnly")}</button>
    <button type="button" aria-pressed={status === "todo"} onClick={() => onChange("todo")}>{t("notifications.attention.filterTodo")}</button>
    <button type="button" aria-pressed={status === "done"} onClick={() => onChange("done")}>{t("notifications.attention.filterDone")}</button>
    <button type="button" aria-pressed={status === "dismissed"} onClick={() => onChange("dismissed")}>{t("notifications.attention.state.dismissed")}</button>
  </div>;
}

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
  status: AttentionFilterStatus;
  kind?: string;
  limit: number;
  variant: "bell" | "page";
}

export function NotificationList(props: ListProps) {
  const Identity = appFor("agent")?.Identity ?? StaticIdentity;
  return <Identity>{identity => <Rows key={identity?.id} {...props} identity={identity}/>}</Identity>;
}

function Rows({ status, kind, limit, variant, identity }: ListProps & { identity?: AppIdentity }) {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const version = useVersion();
  // Keep the last result in place while a filter loads, without exposing stale actions.
  const [result, setResult] = useState<{ status: AttentionFilterStatus; kind?: string; items: AttentionItemView[] }>();
  const changing = result && (result.status !== status || result.kind !== kind);
  const list = useRef<HTMLUListElement>(null);
  const [loadMore, setLoadMore] = useState<() => void>();
  const [scrollEnabled, setScrollEnabled] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    setScrollEnabled(false);
    setFailure("");
  }, [status, kind]);

  useEffect(() => {
    let current = true;
    let pending = false;
    async function load(before?: string) {
      if (!current || pending) return;
      pending = true;
      setLoadingMore(Boolean(before));
      setLoadMore(undefined);
      try {
        const page = await listAttention({ limit, before, status, ...(kind ? { kind } : {}) });
        if (!current) return;
        setResult(previous => ({
          status, kind, items: before && previous ? [...previous.items, ...page.items] : page.items,
        }));
        if (page.next) setLoadMore(() => () => void load(page.next));
        setUnread(page.unread);
        setFailure("");
      } catch (error) {
        if (current) setFailure((error as Error).message);
      } finally {
        pending = false;
        if (current) setLoadingMore(false);
      }
    }
    void load();
    return () => { current = false; };
  }, [version, status, kind, limit, identity?.id, identity?.name]);

  // Only observe the last row after the reader has asked for more in this filter.
  useEffect(() => {
    const last = list.current?.lastElementChild;
    if (changing || !scrollEnabled || !last || !loadMore) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer.disconnect();
        loadMore();
      }
    }, { root: list.current, rootMargin: "0px 0px 120px" });
    observer.observe(last);
    return () => observer.disconnect();
  }, [changing, scrollEnabled, loadMore]);

  const act = (event: MouseEvent, work: () => Promise<unknown>) => {
    // The list stays open: the bell's panel closes on a click of anything else it holds.
    event.preventDefault();
    event.stopPropagation();
    void work().then(refresh, (error: Error) => setFailure(error.message));
  };

  if (failure) return <p className="nt-empty" role="alert">{failure}</p>;
  if (!result) return <LoadingBar placement="list" label={t("notifications.loading")}/>;
  const { items: entries } = result;
  if (!entries.length) {
    let message = t("notifications.none");
    if (result.status === "dismissed") message = t("notifications.noneDismissed");
    if (result.status === "todo") message = t("notifications.noTasks");
    if (result.status === "unread") message = t("notifications.noneUnread");
    if (changing) return <LoadingBar placement="list" label={t("notifications.loading")}/>;
    return <p className="nt-empty"><Bell size={48} aria-hidden/>{message}</p>;
  }
  // The task queue is ordered by priority, so dates do not form contiguous groups there.
  const grouped = variant === "page" && result.status !== "todo";
  const calendar = grouped ? activityCalendar() : undefined;
  const today = calendar?.daysAgo(0) ?? 0;
  const yesterday = calendar?.daysAgo(1) ?? 0;
  const section = (at: number) => at >= today ? "workspace.section.today" : at >= yesterday ? "workspace.section.yesterday" : "workspace.section.earlier";
  const time = grouped ? displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" }) : undefined;
  const sessionUser = session?.principal?.user;
  const sessionOwner: AgentOwnerBadge | undefined = sessionUser
    ? { kind: "person", id: sessionUser.id, name: sessionUser.name, ...(sessionUser.picture ? { picture: sessionUser.picture } : {}) }
    : undefined;
  return <>
    {changing && <LoadingBar label={t("notifications.loading")}/>}
    <ul key={`${result.status}:${result.kind ?? ""}`} ref={list} className="nt-list" aria-busy={changing} inert={changing} aria-label={t("notifications.title")}>
      {entries.map((entry, index) => {
        const active = isAttentionTodo(entry.state);
        const heading = grouped && (!index || section(entry.at) !== section(entries[index - 1].at));
        const important = entry.level === "P0" || entry.level === "P1";
        const row = <li className={`nt-item ${entry.readAt === undefined ? "unread" : ""}`} data-level={entry.level} data-state={entry.state} data-decision={entry.decision ? "true" : "false"}>
          <a
            {...(!entry.decision && documentTarget(entry.link))}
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
              ) : entry.actor ? <PersonChip id={entry.actor.id} name={entry.actor.name} picture={entry.actor.picture} size={40} avatarOnly defer embedded/> : <ProductIcon kind={entry.app} size={40}/>}
            </span>
            <span className="nt-text">
              <span className="nt-title-row">
                <span className="nt-title">{attentionText(t, entry, entry.title)}</span>
              </span>
              {entry.body && <span className="nt-body">{attentionText(t, entry, entry.body)}</span>}
              <span className="nt-meta">
                <span>
                  {entry.personalAgent ? <UserText>{entry.personalAgent.id === identity?.id ? identity.name : entry.personalAgent.name}</UserText> : sourceName(entry.app, locale)}
                  {" · "}
                  <time dateTime={new Date(entry.at).toISOString()}>{time && entry.at >= yesterday ? time(entry.at) : ago(entry.at, locale)}</time>
                </span>
                {important && <span className={`nt-level nt-level-${entry.level.toLowerCase()}`}>{t(entry.level === "P0" ? "notifications.attention.urgent" : "notifications.attention.important")}</span>}
                {entry.onBehalfOfUserName && <span className="nt-state-pill">{t("notifications.attention.onBehalfOf", { name: entry.onBehalfOfUserName })}</span>}
                {!active && entry.state !== "dismissed" && <span className="nt-state-pill">{t(`notifications.attention.state.${entry.state}`)}</span>}
              </span>
            </span>
            {entry.readAt === undefined && <span className="nt-dot" role="img" aria-label={t("notifications.unread")}/>}
          </a>
          {entry.state === "dismissed" ? <button type="button" className="nt-text-button nt-restore" onClick={(event) => act(event, () => restoreAttention(entry.id))}>
            <Undo2 size={18} aria-hidden/>{t("notifications.restore")}
          </button> : <span className="nt-actions">
            {entry.readAt === undefined
              ? <button type="button" aria-label={t("notifications.markRead")} title={t("notifications.markRead")} onClick={(event) => act(event, () => mark({ ids: [entry.id] }))}><Check size={20}/></button>
              : <button type="button" aria-label={t("notifications.markUnread")} title={t("notifications.markUnread")} onClick={(event) => act(event, () => mark({ ids: [entry.id], read: false }))}><Mail size={20}/></button>}
            {active && <button type="button" aria-label={t("notifications.attention.dismiss")} title={t("notifications.attention.dismiss")} onClick={(event) => act(event, () => dismissAttention(entry.id))}><X size={20}/></button>}
          </span>}
        </li>;
        return <Fragment key={entry.id}>
          {heading && <li role="presentation"><h3 className="nt-day">{t(section(entry.at))}</h3></li>}
          {row}
        </Fragment>;
      })}
    </ul>
    {!changing && loadMore && !scrollEnabled && <button type="button" className="nt-more" onClick={(event) => {
      event.stopPropagation();
      if (variant === "bell") setScrollEnabled(true);
      loadMore();
    }}>{t("notifications.showMore")}{variant === "bell" && <ChevronDown size={18} aria-hidden/>}</button>}
    {!changing && scrollEnabled && (loadingMore || loadMore) && <span className="nt-scroll-status" role="status">
      {loadingMore ? <LoadingBar label={t("notifications.loading")}/> : t("notifications.scrollMore")}
    </span>}
  </>;
}
