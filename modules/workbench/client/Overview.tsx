import { useMemo, useState, type ReactNode } from "react";
import { describe } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate, formatWhen } from "@open-workspace/client-core/model";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { CalendarDays, Check, ChevronRight, ClipboardList, FileText, FolderKanban, Mail, MessagesSquare } from "@open-workspace/client-core/ui/icons";
import { activityByDay, categories, linkedWork, monthlyBuckets, type Activity, type Category, type WorkWindow } from "./activity";
import type { Results } from "./sources";

const icons = { approvals: ClipboardList, tasks: Check, calendar: CalendarDays, drive: FileText, mail: Mail, chat: MessagesSquare };
type Summary = ReturnType<typeof activityByDay>;
type Filter = Category | "all";

export function useOverview(data: Results, personal: Activity[], window: WorkWindow) {
  return useMemo(() => {
    const records = [...personal, ...Object.values(data).flatMap(batch => batch?.history ?? [])];
    const summary = activityByDay(window, records, data.insights?.daily);
    const projects = linkedWork(data.projects?.projects ?? [], summary.recent);
    return { ...summary, projects, window };
  }, [data, personal, window]);
}

type Overview = ReturnType<typeof useOverview>;

function duration(minutes: number, t: ReturnType<typeof useT>) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return t("workbench.minutes", { count: rest });
  return t("workbench.hours", { count: hours }) + (rest ? " " + t("workbench.minutes", { count: rest }) : "");
}

interface StatsProps {
  data: Results;
  summary: Summary;
  enabled: Category[];
  selected: Filter;
  choose(filter: Filter): void;
}

export function sourceStatus(data: Results, kind: Category) {
  const batches = kind === "mail" ? [data.mail, data.outbox] : kind === "calendar" ? [data.calendar]
    : kind === "drive" ? [data.evidence] : [data.evidence, data[kind]];
  if (batches.includes(null)) return "failed";
  if (batches.includes(undefined)) return "loading";
  if (kind === "mail" && data.mail?.noMailbox) return "missing";
  if (batches.some(batch => batch?.incomplete || batch?.partial?.some(source => source === kind))) return "partial";
  return "ready";
}

export function Metrics({ summary, data, enabled, selected, choose }: StatsProps) {
  const t = useT();
  const { recent, buckets } = summary;
  const series = buckets.length > 31 ? monthlyBuckets(buckets) : buckets;
  const counts = (action: Activity["action"]) => recent.filter(item => item.action === action).length;
  const detail = {
    tasks: t("workbench.openCount", { count: data.tasks?.rows.length ?? 0, overdue: data.tasks?.rows.filter(item => item.overdue).length ?? 0 }),
    calendar: data.agenda ? t("workbench.aheadCount", { count: data.agenda.rows.length }) : t(data.agenda === null ? "workbench.partial" : "workbench.loading"),
    drive: t("workbench.fileCount", { created: counts("created"), edited: counts("edited") }),
    mail: t("workbench.mailCount", { received: counts("received"), sent: counts("outgoing") }),
    approvals: t("workbench.approvalCount", { sent: counts("submitted"), processed: counts("decided") + counts("returned") }),
    chat: t("workbench.unreadCount", { count: data.chat?.unread ?? 0, mentions: data.chat?.mentions ?? 0 }),
  };
  return <section className="wb-metrics" aria-label={t("workbench.stats")}>
    {enabled.map(kind => {
      const Icon = icons[kind];
      const status = sourceStatus(data, kind);
      const values = series.map(bucket => bucket.entries.filter(item => item.kind === kind).length);
      const total = values.reduce((sum, count) => sum + count, 0);
      const labelCount = status === "ready" ? total : status === "partial" && total ? total + "+" : "—";
      const max = Math.max(1, ...values);
      const label = t(`workbench.stat.${kind}`);
      return <button type="button" key={kind} className={"wb-metric wb-tone-" + kind}
        aria-pressed={selected === kind} aria-controls="wb-activity" onClick={() => choose(selected === kind ? "all" : kind)}>
        <span className="wb-metric-top"><span className="wb-mark"><Icon size={16} aria-hidden/></span>{label}</span>
        <span className="wb-value">
          <strong>{labelCount}</strong>
          {status === "ready" && total > 0 && values.length > 1 && <span className="wb-spark" aria-hidden>
            {values.map((value, index) => <i key={index} style={{ height: Math.max(6, 100 * value / max) + "%", opacity: value ? 1 : .2 }}/>)}
          </span>}
        </span>
        <small>{status === "ready" ? detail[kind] : status === "loading" ? t("workbench.loading") : status === "missing" ? t("workbench.mailMissing") : status === "partial" ? t("workbench.incomplete") : t("workbench.partial")}</small>
      </button>;
    })}
  </section>;
}

interface ActivityProps extends StatsProps {
  summary: Overview;
  project?: string;
  footer?: ReactNode;
  reviewLast?(): void;
  chooseProject(href?: string): void;
}

export function ActivityFeed({ summary, enabled, data, selected, choose, project, chooseProject, footer, reviewLast }: ActivityProps) {
  const t = useT();
  const locale = useLocale();
  const [month, setMonth] = useState<string>();
  const [day, setDay] = useState<string>();
  const [fileKind, setFileKind] = useState<string>();
  const [limit, setLimit] = useState(5);
  const { buckets, recent, projects } = summary;
  const focus = projects.find(row => row.project.href === project);
  const allowed = focus && new Set(focus.entries);
  const fileKinds = new Map<string, number>();
  if (selected === "drive") {
    for (const { fileKind: kind } of focus?.entries ?? recent) {
      if (kind) fileKinds.set(kind, (fileKinds.get(kind) ?? 0) + 1);
    }
  }
  const activeKind = fileKind && fileKinds.has(fileKind) ? fileKind : undefined;
  const matches = (entry: Activity) => (selected === "all" || entry.kind === selected)
    && (!allowed || allowed.has(entry)) && (!activeKind || entry.fileKind === activeKind);
  const dates = buckets.filter(bucket => !month || bucket.date.startsWith(month));
  const byMonth = !month && dates.length > 31;
  const filtered = dates.map(bucket => ({ ...bucket, entries: bucket.entries.filter(matches) }));
  const daily = byMonth ? monthlyBuckets(filtered) : filtered;
  const active = daily.find(bucket => bucket.date === day);
  const items = active?.entries ?? filtered.slice().reverse().flatMap(bucket => bucket.entries);
  const max = Math.max(1, ...daily.map(bucket => bucket.entries.length));
  const tabs: Filter[] = ["all", ...enabled];
  const labels = (at: number) => displayDate(at, locale, { month: "numeric", day: "numeric" });
  const tick = (at: number) => byMonth ? displayDate(at, locale, { month: "short" }) : labels(at);
  const sources = selected === "all" ? enabled : [selected];
  const statuses = sources.map(kind => sourceStatus(data, kind));
  const partial = statuses.includes("failed") || statuses.includes("partial");
  const loading = statuses.includes("loading");
  const limited = data.mail?.incomplete || data.outbox?.incomplete;
  const empty = !loading && !partial && !recent.length;
  const related = projects.filter(row => row.entries.length).slice(0, 3);
  return <section className="wb-footprint" id="wb-activity" aria-label={t("workbench.updates")}>
    <div className="wb-section-top">
      <h2>{t("workbench.updates")}</h2>
      <div className="wb-feed-tabs" role="group" aria-label={t("workbench.filterActivity")}>
        {tabs.map(id => <button type="button" key={id} aria-pressed={selected === id}
          onClick={() => { choose(id); setLimit(5); setDay(undefined); setFileKind(undefined); }}>
          {id !== "all" && <i className={"wb-dot wb-tone-" + id} aria-hidden/>}{t(`workbench.feed.${id}`)}
        </button>)}
      </div>
    </div>
    {focus && <button type="button" className="wb-clear" onClick={() => chooseProject()}>
      <FolderKanban size={16}/><bdi>{focus.project.title}</bdi>{t("workbench.clearFilter")}
    </button>}
    {!focus && selected === "all" && related.length > 0 && <div className="wb-related">
      <small>{t("workbench.related")}</small>
      {related.map(({ project, entries }) => <button type="button" key={project.href} onClick={() => chooseProject(project.href)}>
        <FolderKanban size={14} aria-hidden/><bdi>{project.title}</bdi><span>{entries.length}</span>
      </button>)}
    </div>}
    {fileKinds.size > 0 && <div className="wb-kinds">
      {[...fileKinds].map(([kind, count]) => <button type="button" key={kind} aria-pressed={kind === fileKind}
        onClick={() => { setFileKind(kind === fileKind ? undefined : kind); setDay(undefined); setLimit(5); }}>
        <ProductIcon kind={kind} size={16}/>{describe(kind).label} <span>{count}</span>
      </button>)}
    </div>}
    {!!recent.length && daily.length > 1 && <div className="wb-plot" role="group" aria-label={t(byMonth ? "workbench.byMonth" : "workbench.byDay")}>
      {daily.map((bucket, index) => {
        const count = bucket.entries.length;
        const title = t("workbench.bucket", { date: byMonth ? displayDate(bucket.start, locale, { year: "numeric", month: "long" }) : labels(bucket.start), count });
        const step = Math.ceil(daily.length / 6);
        const showDate = daily.length <= 7 || (index % step === 0 && daily.length - index > step / 2 + 1) || index === daily.length - 1;
        return <button type="button" key={bucket.date} title={title} aria-label={title} aria-pressed={active === bucket}
          onClick={() => {
            if (byMonth) setMonth(bucket.date);
            else setDay(active === bucket ? undefined : bucket.date);
            setLimit(5);
          }}>
          <span className="wb-stack">
            {!!count && daily.length <= 7 && <small>{count}</small>}
            {categories.map(kind => {
              const n = bucket.entries.filter(item => item.kind === kind).length;
              return n > 0 && <i key={kind} className={"wb-tone-" + kind} style={{ height: 64 * n / max + "%" }}/>;
            })}
          </span>
          <small>{showDate && tick(bucket.start)}</small>
        </button>;
      })}
    </div>}
    {!empty && <div className="wb-feed-info">
      {!!items.length && <small>{t("workbench.rangeCount", {
        range: active ? labels(active.start) : dates.length === 1 ? labels(dates[0].start)
          : dates[0].date + " – " + dates[dates.length - 1].date, count: items.length,
      })}</small>}
      {(active || month) && <button type="button" onClick={() => { setDay(undefined); setMonth(undefined); setLimit(5); }}>{t("workbench.wholePeriod")}</button>}
      <details><summary>{t("workbench.howCounted")}</summary><p>{t("workbench.method")}</p></details>
    </div>}
    {partial && <p role="status">{t("workbench.partialNote")}</p>}
    {limited && (selected === "mail" || selected === "all") && <p>{t("workbench.limitedMail")}</p>}
    {!items.length && loading && <p>{t("workbench.loading")}</p>}
    {!items.length && !loading && !partial && <div className="wb-quiet">
      {empty && selected === "all" ? <>
        <span className="wb-symbol wb-projects"><CalendarDays size={20} aria-hidden/></span>
        <div><strong>{t(reviewLast ? "workbench.firstWeek" : "workbench.quiet")}</strong>
          <p>{t(enabled.includes("tasks") && enabled.includes("drive") ? "workbench.firstHint" : "workbench.emptyHint")}</p>
        </div>
      </> : <p>{t("workbench.quiet")}</p>}
      {reviewLast && selected === "all" && <button type="button" onClick={reviewLast}>{t("workbench.reviewLast")}</button>}
      {!active && selected !== "all" && <button type="button" onClick={() => choose("all")}>{t("workbench.showAll")}</button>}
    </div>}
    {items.slice(0, limit).map(entry => {
      const Icon = icons[entry.kind];
      const linked = !focus && projects.find(item => item.entries.includes(entry));
      const subtitle = [t(`workbench.action.${entry.action}`), entry.person].filter(Boolean).join(" · ");
      return <a key={entry.action + entry.href + entry.at} className={"wb-row wb-activity-item wb-tone-" + entry.kind} href={entry.href}>
        {entry.fileKind ? <ProductIcon kind={entry.fileKind} size={30}/> : entry.person
          ? <Avatar user={{ name: entry.person }} size={32}/> : <span className="wb-mark"><Icon size={18}/></span>}
        <span className="wb-copy"><bdi>{entry.unread && <i className="wb-dot"/>}{entry.title}</bdi><small>{subtitle}</small></span>
        {linked && <span className="wb-context"><FolderKanban size={14}/><bdi>{linked.project.title}</bdi></span>}
        <small>{formatWhen(entry.at, locale)}</small>
      </a>;
    })}
    <div className="wb-feed-actions">
      {items.length > limit && <button type="button" onClick={() => setLimit(value => value + 10)}>{t("workbench.loadMore")}</button>}
      {(!!items.length || !!data.approved?.rows.length || !!data.tasks?.rows.length || !!data.approvals?.rows.length) && footer}
    </div>
  </section>;
}

export function Communications({ summary, data, channels }: {
  summary: Overview; data: Results; channels: ("chat" | "mail")[];
}) {
  const t = useT();
  const locale = useLocale();
  const sources = channels.includes("mail") ? [...channels, "outbox" as const] : channels;
  const messages = [...summary.recent.filter(entry => entry.kind === "mail"), ...(data.chat?.messages ?? []).filter(entry => entry.at >= summary.buckets[0].start && entry.at < summary.window.end)];
  const priority = (item: Activity) => item.mentions ? 2 : item.unread ? 1 : 0;
  messages.sort((a, b) => priority(b) - priority(a) || b.at - a.at);
  if (!messages.length) {
    if (sources.some(id => data[id] === null)) return <p role="status">{t("workbench.unavailable")}</p>;
    return <p>{sources.some(id => !data[id]) ? t("workbench.loading") : t("workbench.contactEmpty")}</p>;
  }
  return <>{messages.slice(0, 3).map(item => {
    const Icon = icons[item.kind];
    const sender = item.person || t(`workbench.action.${item.action}`);
    return <a key={item.action + item.href} href={item.href} className={"wb-row wb-tone-" + item.kind}>
      <span className="wb-mark"><Icon size={18} aria-hidden/></span>
      <span className="wb-copy"><bdi>{item.title}</bdi><small>{sender}</small></span>
      <small className="wb-stamp">{formatWhen(item.at, locale)}
        {item.unread && <span>{item.mentions ? t("workbench.mention", { count: item.mentions }) : t("workbench.unread")}</span>}
      </small>
    </a>;
  })}</>;
}

export function TimeSummary({ summary }: { summary: Summary }) {
  const t = useT();
  const { buckets } = summary;
  if (!buckets.some(day => day.insights)) return null;
  const meetings = buckets.reduce((a, b) => a + (b.insights?.meetingMinutes ?? 0), 0);
  const focus = buckets.reduce((a, b) => a + (b.insights?.focusMinutes ?? 0), 0);
  if (!(meetings + focus)) return null;
  return <div className="wb-time">
    <small>{t("workbench.periodTime")} · {buckets[0].date} – {buckets[buckets.length - 1].date}</small>
    <div><span>{t("workbench.meetingTime")}</span><strong>{duration(meetings, t)}</strong></div>
    <div><span>{t("workbench.focusTime")}</span><strong>{duration(focus, t)}</strong></div>
    <div className="wb-duration" aria-hidden><i style={{ width: meetings / (meetings + focus) * 100 + "%" }}/></div>
  </div>;
}

export function ProjectWork({ summary, data, focus }: { summary: Overview; data: Results; focus(href: string): void }) {
  const t = useT();
  const locale = useLocale();
  return <div className="wb-project-cards">
    {summary.projects.slice(0, 4).map(({ project, entries }) => {
      const tasks = data.tasks?.rows.filter(task => task.resource && project.resources.includes(task.resource));
      const latest = entries[0];
      return <article key={project.href}>
        <a href={project.href}><span className="wb-symbol wb-projects"><FolderKanban size={18}/></span>
          <span className="wb-copy"><bdi>{project.title}</bdi><small>{t("workbench.memberCount", { count: project.members })}
            {tasks && " · " + t("workbench.projectTasks", { count: tasks.length })}</small></span>
          {project.due && <small>{t("workbench.due", { date: displayDate(project.due, locale, { month: "short", day: "numeric" }) })}</small>}
          <ChevronRight size={16} aria-hidden/>
        </a>
        {!!latest && <button type="button" title={latest.title} onClick={() => focus(project.href)}>
          <span>{t("workbench.projectActivity", { count: entries.length })}</span><bdi>{latest.title}</bdi>
        </button>}
        {!latest && <small>{t("workbench.updated", { when: formatWhen(project.at!, locale) })}</small>}
      </article>;
    })}
  </div>;
}
