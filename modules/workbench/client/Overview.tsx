import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useId, useMemo, useState, type ReactNode } from "react";
import { describe } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats, displayNumber } from "@open-workspace/client-core/localization";
import { displayDate, formatWhen } from "@open-workspace/client-core/model";
import { Modal, ProductIcon } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CalendarDays, Check, ChevronRight, ClipboardList, FileText, FolderKanban, Mail, MessagesSquare, X } from "@open-workspace/client-core/ui/icons";
import { activityByDay, categories, linkedWork, monthlyBuckets, workDates, type Activity, type Category, type WorkWindow } from "./activity";
import type { Results, Row } from "./sources";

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

export function sourceStatus(data: Results, kind: Category) {
  const batches = kind === "mail" ? [data.mail, data.outbox] : kind === "calendar" ? [data.calendar]
    : kind === "drive" ? [data.evidence] : [data.evidence, data[kind]];
  if (batches.includes(null)) return "failed";
  if (batches.includes(undefined)) return "loading";
  if (kind === "mail" && data.mail?.noMailbox) return "missing";
  if (batches.some(batch => batch?.incomplete || batch?.partial?.some(source => source === kind))) return "partial";
  return "ready";
}

interface Slice {
  label: string;
  rows?: Row[];
  actions?: Activity["action"][];
}

interface Inspection { kind: Category; part?: number; bucket?: string }

export function Metrics({ summary, data, enabled }: { summary: Overview; data: Results; enabled: Category[] }) {
  const t = useT();
  const locale = useLocale();
  const titleId = useId();
  const [view, inspect] = useState<Inspection>();
  const { recent, buckets } = summary;
  const series = buckets.length > 31 ? monthlyBuckets(buckets) : buckets;
  const tasks = data.tasks?.rows ?? [];
  const rooms = data.chat?.messages ?? [];
  const current = (key: string, rows: Row[], count = rows.length): Slice => ({ label: t(key, { count }), rows });
  const history = (key: string, ...actions: Activity["action"][]): Slice => ({
    label: t(key, { count: recent.filter(item => actions.includes(item.action)).length }), actions,
  });
  const parts: Record<Category, Slice[]> = {
    tasks: [current("workbench.openCount", tasks), current("workbench.lateCount", tasks.filter(row => row.overdue))],
    calendar: data.agenda ? [current("workbench.aheadCount", data.agenda.rows)] : [],
    drive: [history("workbench.createdCount", "created"), history("workbench.editedCount", "edited")],
    mail: [history("workbench.receivedCount", "received"), history("workbench.sentCount", "outgoing")],
    approvals: [history("workbench.filedCount", "submitted"), history("workbench.reviewedCount", "decided", "returned")],
    chat: [current("workbench.unreadCount", rooms.filter(row => row.unread)),
      current("workbench.mention", rooms.filter(row => row.mentions), data.chat?.mentions ?? 0)],
  };
  const active = view && view.part !== undefined ? parts[view.kind][view.part] : undefined;
  const close = () => inspect(undefined);
  return <>
    <section className="wb-metrics" aria-label={t("workbench.stats")}>
      {enabled.map(kind => {
        const Icon = icons[kind];
        const status = sourceStatus(data, kind);
        const values = series.map(bucket => bucket.entries.filter(item => item.kind === kind).length);
        const total = values.reduce((sum, count) => sum + count, 0);
        const count = status === "ready" ? displayNumber(total) : status === "partial" && total ? displayNumber(total) + "+" : "—";
        const max = Math.max(1, ...values);
        const label = t(`workbench.stat.${kind}`);
        return <div key={kind} className={"wb-metric wb-tone-" + kind}>
          <button type="button" className="wb-inspect" aria-haspopup="dialog" onClick={() => inspect({ kind })}>
            <span className="wb-metric-top"><span className="wb-mark"><Icon size={16} aria-hidden/></span>{label}
              <ChevronRight size={14} aria-hidden/></span>
            <strong>{count}</strong>
          </button>
          {status === "ready" && values.filter(value => value > 0).length > 1 && <div className="wb-spark" role="group" aria-label={label}>
            {values.map((value, index) => {
              const bucket = series[index];
              const date = displayDate(bucket.start, locale, buckets.length > 31
                ? { year: "numeric", month: "long" } : { dateStyle: "medium" });
              const title = t("workbench.bucket", { date, count: value });
              return <button type="button" key={bucket.date} title={title} aria-label={title} aria-haspopup="dialog"
                tabIndex={-1} onClick={() => inspect({ kind, bucket: bucket.date })}>
                <i style={{ height: Math.max(6, 100 * value / max) + "%", opacity: value ? 1 : .2 }}/>
              </button>;
            })}
          </div>}
          <small>{status === "ready" ? parts[kind].length ? parts[kind].map((part, i) => <span key={i}>
            {i > 0 && " · "}<button type="button" aria-haspopup="dialog" onClick={() => inspect({ kind, part: i })}>{part.label}</button>
          </span>) : data.agenda === null ? t("workbench.partial") : <LoadingBar label={t("workbench.loading")}/>
            : status === "loading" ? <LoadingBar label={t("workbench.loading")}/> : t(status === "missing" ? "workbench.mailMissing"
              : status === "partial" ? "workbench.incomplete" : "workbench.partial")}</small>
        </div>;
      })}
    </section>
    {view && <Modal className={"wb-details wb-tone-" + view.kind} labelledBy={titleId} onClose={close}>
      <header>
        <div>
          <h2 id={titleId}>{active ? t(`workbench.feed.${view.kind}`) + " · " + active.label : t(`workbench.stat.${view.kind}`)}</h2>
          <small>{active?.rows ? t(view.kind === "calendar" ? "workbench.title.calendar" : "workbench.current")
            : workDates(buckets[0].date, buckets[buckets.length - 1].date, displayFormats())}</small>
        </div>
        <button type="button" className="icon-button" aria-label={t("workspace.close")} onClick={close}><X size={20}/></button>
      </header>
      <div className="wb-detail-body">
        {active?.rows ? <CurrentRows rows={active.rows}/> : sourceStatus(data, view.kind) === "missing"
          ? <p>{t("workbench.mailMissing")}</p>
          : <ActivityFeed data={data} summary={summary} selected={view.kind} enabled={enabled}
            detail={view} actions={active?.actions}/>}
      </div>
    </Modal>}
  </>;
}

function CurrentRows({ rows }: { rows: Row[] }) {
  const t = useT();
  const locale = useLocale();
  const [limit, setLimit] = useState(20);
  if (!rows.length) return <p>{t("workbench.noneNow")}</p>;
  return <>
    {rows.slice(0, limit).map(row => <a key={row.href} className="wb-row" href={row.href}>
      <span className="wb-copy"><bdi>{row.title}</bdi>
        {row.detail && <small className={row.overdue ? "wb-late" : ""}>{row.detail}</small>}</span>
      {"mentions" in row && typeof row.mentions === "number" && row.mentions > 0
        ? <small>{t("workbench.mention", { count: row.mentions })}</small>
        : row.at !== undefined && !row.overdue && (!row.detail || row.end !== undefined) && <small>{formatWhen(row.at, locale)}</small>}
      <ChevronRight size={16} aria-hidden/>
    </a>)}
    {limit < rows.length && <button type="button" onClick={() => setLimit(limit + 20)}>{t("workbench.loadMore")}</button>}
  </>;
}

interface ActivityProps {
  summary: Overview;
  data: Results;
  enabled: Category[];
  selected: Filter;
  detail?: Inspection;
  actions?: Activity["action"][];
  choose?(filter: Filter): void;
  project?: string;
  footer?: ReactNode;
  reviewLast?(): void;
  chooseProject?(href?: string): void;
}

export function ActivityFeed({ summary, enabled, data, selected, choose, project, chooseProject, footer, reviewLast, detail, actions }: ActivityProps) {
  const t = useT();
  const locale = useLocale();
  const [month, setMonth] = useState(detail?.bucket?.length === 7 ? detail.bucket : undefined);
  const [day, setDay] = useState(detail?.bucket?.length === 10 ? detail.bucket : undefined);
  const [fileKind, setFileKind] = useState<string>();
  const [limit, setLimit] = useState(detail ? 20 : 5);
  const { buckets, recent, projects } = summary;
  const focus = projects.find(row => row.project.href === project);
  const allowed = focus && new Set(focus.entries);
  const fileKinds = new Map<string, number>();
  if (selected === "drive") {
    for (const { fileKind: kind, action } of focus?.entries ?? recent) {
      if (kind && (!actions || actions.includes(action))) fileKinds.set(kind, (fileKinds.get(kind) ?? 0) + 1);
    }
  }
  const activeKind = fileKind && fileKinds.has(fileKind) ? fileKind : undefined;
  const matches = (entry: Activity) => (selected === "all" || entry.kind === selected)
    && (!actions || actions.includes(entry.action)) && (!allowed || allowed.has(entry)) && (!activeKind || entry.fileKind === activeKind);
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
  return <section className="wb-footprint" id={detail ? undefined : "wb-activity"} tabIndex={-1} aria-label={t("workbench.updates")}>
    {choose && <div className="wb-section-top">
      <h2>{t("workbench.updates")}</h2>
      <div className="wb-feed-tabs" role="group" aria-label={t("workbench.filterActivity")}>
        {tabs.map(id => <button type="button" key={id} aria-pressed={selected === id}
          onClick={() => { choose(id); setLimit(5); setDay(undefined); setFileKind(undefined); }}>
          {id !== "all" && <i className={"wb-dot wb-tone-" + id} aria-hidden/>}{t(`workbench.feed.${id}`)}
        </button>)}
      </div>
    </div>}
    {focus && chooseProject && <button type="button" className="wb-clear" onClick={() => chooseProject()}>
      <FolderKanban size={16}/><bdi>{focus.project.title}</bdi>{t("workbench.clearFilter")}
    </button>}
    {chooseProject && !focus && selected === "all" && related.length > 0 && <div className="wb-related">
      <small>{t("workbench.related")}</small>
      {related.map(({ project, entries }) => <button type="button" key={project.href} onClick={() => chooseProject(project.href)}>
        <FolderKanban size={14} aria-hidden/><bdi>{project.title}</bdi><span>{displayNumber(entries.length)}</span>
      </button>)}
    </div>}
    {fileKinds.size > 0 && <div className="wb-kinds">
      {[...fileKinds].map(([kind, count]) => <button type="button" key={kind} aria-pressed={kind === fileKind}
        onClick={() => { setFileKind(kind === fileKind ? undefined : kind); setDay(undefined); setLimit(5); }}>
        <ProductIcon kind={kind} size={16}/>{describe(kind).label} <span>{displayNumber(count)}</span>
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
            {!!count && daily.length <= 7 && <small>{displayNumber(count)}</small>}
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
          : workDates(dates[0].date, dates[dates.length - 1].date, displayFormats()), count: items.length,
      })}</small>}
      {(active || month) && <button type="button" onClick={() => { setDay(undefined); setMonth(undefined); setLimit(5); }}>{t("workbench.wholePeriod")}</button>}
      <details><summary>{t("workbench.howCounted")}</summary><p>{t("workbench.method")}</p></details>
    </div>}
    {partial && <p role="status">{t("workbench.partialNote")}</p>}
    {limited && (selected === "mail" || selected === "all") && <p>{t("workbench.limitedMail")}</p>}
    {!items.length && loading && <LoadingBar label={t("workbench.loading")}/>}
    {!items.length && !loading && !partial && <div className="wb-quiet">
      {empty && selected === "all" ? <>
        <span className="wb-symbol wb-projects"><CalendarDays size={20} aria-hidden/></span>
        <div><strong>{t(reviewLast ? "workbench.firstWeek" : "workbench.quiet")}</strong>
          <p>{t(enabled.includes("tasks") && enabled.includes("drive") ? "workbench.firstHint" : "workbench.emptyHint")}</p>
        </div>
      </> : <p>{t("workbench.quiet")}</p>}
      {reviewLast && selected === "all" && <button type="button" onClick={reviewLast}>{t("workbench.reviewLast")}</button>}
      {!active && choose && selected !== "all" && <button type="button" onClick={() => choose("all")}>{t("workbench.showAll")}</button>}
    </div>}
    {items.slice(0, limit).map(entry => {
      const Icon = icons[entry.kind];
      const linked = !focus && projects.find(item => item.entries.includes(entry));
      const subtitle = [t(`workbench.action.${entry.action}`), entry.person].filter(Boolean).join(" · ");
      return <a key={entry.action + entry.href + entry.at} className={"wb-row wb-activity-item wb-tone-" + entry.kind} href={entry.href}>
        {entry.fileKind ? <ProductIcon kind={entry.fileKind} size={30}/> : entry.person
          ? <PersonChip id={entry.personId} name={entry.person} size={32} avatarOnly embedded/> : <span className="wb-mark"><Icon size={18}/></span>}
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
  const [filter, setFilter] = useState<"all" | "mail" | "chat">("all");
  const enabled = channels.filter(id => filter === "all" || filter === id);
  const sources = enabled.includes("mail") ? [...enabled, "outbox" as const] : enabled;
  const messages = [
    ...summary.recent.filter(entry => entry.kind === "mail" && enabled.includes("mail")),
    ...(data.chat?.messages ?? []).filter(entry => enabled.includes("chat") && entry.at >= summary.window.start && entry.at < summary.window.end),
  ];
  const priority = (item: Activity) => item.mentions ? 2 : item.unread ? 1 : 0;
  messages.sort((a, b) => priority(b) - priority(a) || b.at - a.at);
  const failed = sources.some(id => data[id] === null);
  const loading = sources.some(id => !data[id]);
  return <>
    {channels.length > 1 && <div className="wb-feed-tabs">
      {(["all", "chat", "mail"] as const).map(id => <button key={id} type="button" aria-pressed={filter === id}
        onClick={() => setFilter(id)}>{t(`workbench.inbox.${id}`)}</button>)}
    </div>}
    {failed && <p role="status">{t("workbench.unavailable")}</p>}
    {!messages.length && !failed && (loading ? <LoadingBar label={t("workbench.loading")}/> : <p>{t("workbench.contactEmpty")}</p>)}
    {messages.slice(0, 5).map(item => {
      const sender = item.person || t(`workbench.action.${item.action}`);
      return <a key={item.action + item.href} href={item.href} className={"wb-row wb-tone-" + item.kind}>
        <PersonChip id={item.personId} name={sender} size={32} avatarOnly embedded/>
        <span className="wb-copy"><bdi>{item.kind === "mail" ? sender : item.title}</bdi>
          <small>{item.kind === "mail" ? item.title : sender}</small></span>
        <small className="wb-stamp">{formatWhen(item.at, locale)}
          {item.unread && <span>{item.mentions ? t("workbench.mention", { count: item.mentions }) : t("workbench.unread")}</span>}
        </small>
      </a>;
    })}
  </>;
}

export function TimeSummary({ summary }: { summary: Summary }) {
  const t = useT();
  const { buckets } = summary;
  if (!buckets.some(day => day.insights)) return null;
  const meetings = buckets.reduce((a, b) => a + (b.insights?.meetingMinutes ?? 0), 0);
  const focus = buckets.reduce((a, b) => a + (b.insights?.focusMinutes ?? 0), 0);
  if (!(meetings + focus)) return null;
  return <div className="wb-time">
    <small>{t("workbench.periodTime")} · {workDates(buckets[0].date, buckets[buckets.length - 1].date, displayFormats())}</small>
    <div><span>{t("workbench.meetingTime")}</span><strong>{duration(meetings, t)}</strong></div>
    <div><span>{t("workbench.focusTime")}</span><strong>{duration(focus, t)}</strong></div>
    <div className="wb-duration" aria-hidden><i style={{ width: meetings / (meetings + focus) * 100 + "%" }}/></div>
  </div>;
}

export function ProjectWork({ summary, data, focus }: { summary: Overview; data: Results; focus(href: string): void }) {
  const t = useT();
  const locale = useLocale();
  const [limit, setLimit] = useState(12);
  const open = new Set(data.tasks?.rows.map(row => row.resource));
  return <div className="wb-project-cards">
    {summary.projects.slice(0, limit).map(({ project, entries }) => {
      const tasks = new Set(project.resources.filter(key => open.has(key)));
      const latest = entries[0];
      return <article key={project.href}>
        <a href={project.href}><span className="wb-symbol wb-projects"><FolderKanban size={18}/></span>
          <span className="wb-copy"><bdi>{project.title}</bdi><small>{t("workbench.memberCount", { count: project.members })}
            {data.tasks && " · " + t("workbench.projectTasks", { count: tasks.size })}</small></span>
          {project.due && <small>{t("workbench.due", { date: displayDate(project.due, locale, { month: "short", day: "numeric" }) })}</small>}
          <ChevronRight size={16} aria-hidden/>
        </a>
        {!!latest && <button type="button" title={latest.title} onClick={() => focus(project.href)}>
          <span>{t("workbench.projectActivity", { count: entries.length })}</span><bdi>{latest.title}</bdi>
        </button>}
        {!latest && <small>{t("workbench.updated", { when: formatWhen(project.at!, locale) })}</small>}
      </article>;
    })}
    {summary.projects.length > limit && <button type="button" onClick={() => setLimit(value => value + 12)}>{t("workbench.loadMore")}</button>}
  </div>;
}
