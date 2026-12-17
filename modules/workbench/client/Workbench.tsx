import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { isSuiteEnabled, sessionScope, useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { Cover } from "@open-workspace/client-core/covers";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { displayTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { displayDate, formatWhen, type WorkspaceFile } from "@open-workspace/client-core/model";
import { filePath, ProductIcon } from "@open-workspace/client-core/shell";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { ArrowUp, CalendarDays, ChevronRight, ClipboardList, Clock3, FileText, FolderKanban, Plus, RefreshCw, Users, Video, Workflow } from "@open-workspace/client-core/ui/icons";
import { EVENT_STORAGE_DAYS, type EventStorageDays } from "@open-workspace/core/event";
import { addDays, calendarDays } from "@open-workspace/intl/time";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { categories, earliestDate, workWindow, type Category, type Period, type Recorded, type WorkWindow } from "./activity";
import { ActivityFeed, Communications, Metrics, ProjectWork, TimeSummary, useOverview } from "./Overview";
import { PeriodControl } from "./Periods";
import { ContactMenu, NewEvent, NewFile, NewGroup, NewLink, NewProject, NewTask, Reports } from "./Actions";
import { readers, fileActivity, recordedActivity, type Row, type Source, type Results } from "./sources";
import "./workbench.css";

const links = {
  tasks: "#/calendar/tasks", calendar: "#/calendar", approvals: "#/approvals", drive: "#/recent",
  mail: "#/mail", chat: "#/chat", projects: "#/projects", flows: "#/flows", groups: "#/groups",
};
type Area = keyof typeof links;

export default function Workbench({ app, files }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const [query, setQuery] = useState("");
  const configured = useModelsConfigured();
  const enabled = useMemo(() => {
    function available(id: string) {
      const entry = appById(id);
      return entry && entry.state !== "planned" && !turnedOff(entry, session?.servicesOff)
        && (!entry.requiresSuite || isSuiteEnabled(session, entry.requiresSuite));
    }
    return { areas: (Object.keys(links) as Area[]).filter(available), secretary: available("copilot") };
  }, [session]);
  return <PageSurface mode="workspace" app={app} className="wb-page" chrome={{ bodyClassName: "wb-body" }}
    barSearch={<SurfaceSearchBox label={t("workbench.search")} value={query} onChange={setQuery}/>}>
    <Dashboard key={JSON.stringify([sessionScope(session), enabled.areas])} areas={enabled.areas} files={files}
      query={query} secretary={configured && !!enabled.secretary}/>
  </PageSurface>;
}

function useWork(areas: Area[], period: Period, select: (value: Period) => void, secretary: boolean) {
  const t = useT();
  const locale = useLocale();
  const zone = displayTimeZone();
  const me = useSession()?.principal?.user.id;
  const [retention, setRetention] = useState<EventStorageDays>(EVENT_STORAGE_DAYS.options[0]);
  const [now, setNow] = useState(Date.now);
  const firstDay = useLocalizationPreferences()?.context.firstDayOfWeek ?? 7;
  const range = useMemo(() => workWindow(zone, now, period, firstDay), [zone, now, period, firstDay]);
  const [data, setData] = useState<Results>({});
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    // A long-lived home page must follow the viewer's local date, including DST changes.
    const fresh = () => {
      if (!document.hidden && Date.now() - now >= 120000) setNow(Date.now());
    };
    const days = calendarDays(zone, now);
    const reset = window.setTimeout(() => setNow(Date.now()), days.start(addDays(days.today, 1)) - now + 50);
    window.addEventListener("focus", fresh);
    document.addEventListener("visibilitychange", fresh);
    return () => {
      window.clearTimeout(reset);
      window.removeEventListener("focus", fresh);
      document.removeEventListener("visibilitychange", fresh);
    };
  }, [zone, now]);
  useEffect(() => {
    const controller = new AbortController();
    const recorded = areas.filter((id): id is Recorded => ["tasks", "drive", "approvals", "chat"].includes(id));
    const read = readers(range, me, locale, t, controller.signal, recorded);
    const queue: Source[] = areas.filter(id => id !== "drive");
    queue.unshift("evidence");
    if (areas.includes("approvals")) {
      queue.push("sent");
      if (secretary) queue.push("approved");
    }
    if (areas.includes("calendar")) queue.push("agenda", "insights");
    if (areas.includes("mail")) queue.push("outbox");
    setData(current => ({ ...current, evidence: undefined, approved: undefined, calendar: undefined, insights: undefined, mail: undefined, outbox: undefined }));
    setRefreshing(true);
    // Keep a slow service from blocking the rest of the overview.
    async function next() {
      while (queue.length && !controller.signal.aborted) {
        const id = queue.shift()!;
        const batch = await read[id]().catch(() => null);
        if (controller.signal.aborted) return;
        if (id === "evidence") {
          const days = batch?.retentionDays ?? EVENT_STORAGE_DAYS.options[0];
          setRetention(days);
          if (range.days[0].date < earliestDate(range.today, days)) {
            select("week");
            return;
          }
        }
        setData(current => ({ ...current, [id]: batch }));
      }
    }
    void Promise.all([next(), next(), next()]).then(() => {
      if (!controller.signal.aborted) setRefreshing(false);
    });
    return () => controller.abort();
  }, [range, areas, me, locale, t, select, secretary]);
  return { data, range, retention, refreshing, refresh: () => setNow(Date.now()) };
}

function Status({ data, ids, empty }: { data: Results; ids: Source[]; empty: string }) {
  const t = useT();
  if (ids.some(id => data[id] === null)) return <p role="status">{t("workbench.unavailable")}</p>;
  if (ids.some(id => data[id] === undefined)) return <p role="status">{t("workbench.loading")}</p>;
  return ids.some(id => data[id]?.rows.length) ? null : <p role="status">{empty}</p>;
}

function Heading({ title, href, count, children }: { title: string; href?: string; count?: string; children?: ReactNode }) {
  return <div className="wb-section-top">
    <h2>{title}{count && <small>{count}</small>}</h2>
    {children}
    {href && <a className="wb-open" href={href} aria-label={title}><ChevronRight size={18} aria-hidden/></a>}
  </div>;
}

function Explore({ href, title, hint, icon }: { href: string; title: string; hint: string; icon: ReactNode }) {
  return <a className="wb-row wb-explore" href={href}>
    <span className="wb-symbol wb-projects">{icon}</span>
    <span className="wb-copy"><strong>{title}</strong><small>{hint}</small></span>
    <ChevronRight size={18} aria-hidden/>
  </a>;
}

interface Props { areas: Area[]; files: WorkspaceFile[]; query: string; secretary: boolean }

function Dashboard({ areas, files, query, secretary }: Props) {
  const t = useT();
  const locale = useLocale();
  const [period, setPeriod] = useState<Period>("week");
  const { data, range, retention, refreshing, refresh } = useWork(areas, period, setPeriod, secretary);
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("all");
  const [category, setCategory] = useState<Category | "all">("all");
  const [project, setProject] = useState<string>();
  const has = (id: Area) => areas.includes(id);
  const catalog = useMemo(() => fileActivity(areas.includes("drive") ? files : []), [areas, files]);
  const personal = useMemo(() => recordedActivity(data, catalog.lookup), [data, catalog]);
  const summary = useOverview(data, personal, range);
  const enabled = categories.filter(has);
  const pending = (["tasks", "approvals"] as const).filter(has);
  const channels = (["mail", "chat"] as const).filter(has);
  const processes: Source[] = [];
  if (has("approvals")) processes.push("sent");
  if (has("flows")) processes.push("flows");
  const todo = pending.filter(id => filter === "all" || filter === id);
  const tagged = (ids: Source[], limit: number) => ids.flatMap(id =>
    (data[id]?.rows ?? []).slice(0, limit).map(row => ({ ...row, id })));
  const total = (ids: Source[]) => {
    const count = ids.reduce((n, id) => n + (data[id]?.rows.length ?? 0), 0);
    if (!count) return undefined;
    return String(count) + (ids.some(id => !data[id] || data[id]?.truncated) ? "+" : "");
  };
  const tasks = tagged(todo, 8).sort((a, b) => Number(!!b.overdue) - Number(!!a.overdue)
    || (a.at ?? Infinity) - (b.at ?? Infinity));
  const running = tagged(processes, 4);
  const term = query.trim().toLocaleLowerCase(locale);
  if (term) {
    const sources = areas.filter(id => id !== "drive");
    const results = [
      ...tagged([...new Set([...sources, ...processes, ...has("calendar") ? ["agenda" as const] : []])], Infinity).map(row => ({
        ...row, id: row.id === "sent" ? "approvals" : row.id === "agenda" ? "calendar" : row.id,
      })),
      ...summary.recent.map(item => ({ title: item.title, href: item.href, id: item.kind })),
      ...catalog.recent.map(file => ({ title: file.name, href: filePath(file), id: "drive" as const })),
    ].filter(item => item.title.toLocaleLowerCase(locale).includes(term));
    const found = [...new Map(results.map(item => [item.href, item])).values()];
    return <main className="wb-main wb-search">
      <h1>{t("workbench.results")}</h1>
      {found.map(item => <a key={item.href} href={item.href}>
        <small>{t(`workbench.title.${item.id}`)}</small><bdi>{item.title}</bdi>
      </a>)}
      {!found.length && <p>{refreshing ? t("workbench.loading") : t("workbench.noMatch")}</p>}
    </main>;
  }
  const changePeriod = (value: Period) => { refresh(); setPeriod(value); setProject(undefined); setCategory("all"); };
  const stats = { data, enabled, summary, selected: category, choose: setCategory };
  return <main className="wb-main" aria-label={t("workbench.title")}>
    <header className="wb-heading">
      <h1>{t("workbench.overview")}</h1>
      <time>{displayDate(range.now, locale, { month: "long", day: "numeric", weekday: "long" })}</time>
      <PeriodControl days={retention} value={period} range={range} select={changePeriod}/>
      <button type="button" className="wb-refresh" disabled={refreshing} onClick={refresh}>
        <RefreshCw size={16} aria-hidden/>{t("workbench.refresh")}
      </button>
    </header>
    {!!enabled.length && <Metrics {...stats} choose={id => { setProject(undefined); setCategory(id); }}/>}
    <div className="wb-primary">
      {!areas.length && <p>{t("workbench.noApps")}</p>}
      {!!enabled.length && <ActivityFeed key={[range.start, range.end, project, category].join("/")} {...stats}
        project={project} chooseProject={setProject}
        reviewLast={period === "week" && !refreshing && !summary.recent.length ? () => changePeriod("lastWeek") : undefined}
        footer={secretary && <Reports summary={summary} data={data} enabled={enabled} period={period} busy={refreshing}/>}/>}
      {secretary && <Secretary/>}
      {has("projects") && <section className="wb-divider" aria-label={t("workbench.title.projects")}>
        <Heading title={t("workbench.title.projects")} href={data.projects?.rows.length ? links.projects : undefined}>
          <NewProject empty={data.projects?.rows.length === 0}/>
        </Heading>
        {data.projects?.rows.length === 0
          ? <Explore href={links.projects} icon={<FolderKanban size={20}/>} title={t("workbench.browseProjects")} hint={t("workbench.empty.projects")}/>
          : <Status data={data} ids={["projects"]} empty={t("workbench.empty.projects")}/>}
        <ProjectWork summary={summary} data={data} focus={href => {
          setProject(href);
          setCategory("all");
          requestAnimationFrame(() => document.getElementById("wb-activity")?.scrollIntoView({ block: "nearest" }));
        }}/>
      </section>}
      {has("drive") && <section className="wb-divider" aria-label={t("workbench.title.drive")}>
        <Heading title={t("workbench.title.drive")} href={catalog.recent.length ? links.drive : undefined}>
          <NewFile empty={!catalog.recent.length}/>
        </Heading>
        {!catalog.recent.length
          ? <Explore href="#/files" icon={<FileText size={20}/>} title={t("workbench.openDrive")} hint={t("workbench.empty.drive")}/>
          : <div className="wb-files">
          {catalog.recent.map(file => <a key={file.id} href={filePath(file)} title={file.name}>
            <div className="wb-cover">{file.protected ? <ProductIcon kind={file.kind} size={40}/> : <Cover file={file}><ProductIcon kind={file.kind} size={40}/></Cover>}</div>
            <div className="wb-file"><ProductIcon kind={file.kind} size={18}/><bdi>{file.name}</bdi></div>
            <small>{formatWhen(file.openedAt!, locale)}</small>
          </a>)}
        </div>}
      </section>}
    </div>
    <aside className="wb-side">
      {!!pending.length && <section aria-label={t("workbench.pending")}>
        <Heading title={t("workbench.pending")} count={total(todo)}>
          {pending.length > 1 && <SelectControl aria-label={t("workbench.filter")} value={filter} onChange={event => setFilter(event.target.value)}>
            <option value="all">{t("workbench.allWork")}</option>
            {pending.map(id => <option key={id} value={id}>{t(`workbench.title.${id}`)}</option>)}
          </SelectControl>}
          {has("tasks") && <button type="button" className="wb-add" aria-expanded={adding} title={t("workbench.newTask")}
            aria-label={t("workbench.newTask")} onClick={() => { setFilter("all"); setAdding(!adding); }}>
            <Plus size={18} aria-hidden/>{!adding && !tasks.length && data.tasks && t("workbench.newTask")}
          </button>}
        </Heading>
        {adding ? <NewTask close={() => setAdding(false)} refresh={refresh}/> : <Status data={data} ids={todo} empty={t("workbench.clear")}/>}
        <div className="wb-todos">
          {tasks.map(row => <a key={row.id + row.href} href={row.href} className="wb-row">
            <span className={"wb-tag wb-" + row.id}>{row.id === "tasks" ? t("workbench.task") : t("workbench.approval")}</span>
            <bdi>{row.title}</bdi>
            <small className={row.overdue ? "wb-late" : ""}>{row.detail}</small>
          </a>)}
        </div>
        <div className="wb-channel-links">{pending.map(id => <a key={id} href={links[id]}>
          {t(`workbench.title.${id}`)}<ChevronRight size={14} aria-hidden/>
        </a>)}</div>
      </section>}
      {has("calendar") && <section aria-label={t("workbench.title.calendar")}>
        <Heading title={t("workbench.title.calendar")}>
          <NewEvent empty={data.agenda?.rows.length === 0}/>
          <a href={links.calendar} aria-label={t("workbench.title.calendar")}><CalendarDays size={18} aria-hidden/></a>
        </Heading>
        <Status data={data} ids={["agenda"]} empty={t("workbench.empty.calendar")}/>
        {data.agenda && data.agenda.rows.length > 0 && <Week range={range} appointments={data.agenda.rows}/>}
        <TimeSummary summary={summary}/>
      </section>}
      {!!channels.length && <section aria-label={t("workbench.contact")}>
        <Heading title={t("workbench.contact")}>
          <ContactMenu data={data} channels={channels}/>
        </Heading>
        <Communications summary={summary} data={data} channels={channels}/>
      </section>}
      {!!processes.length && <section aria-label={t("workbench.processes")}>
        <Heading title={t("workbench.processes")} count={total(processes)} href={has("flows") ? links.flows : links.approvals}>
          {has("flows") && <NewLink href="#/flows?create=flow" empty={!running.length && !!data.flows} label={t("workbench.newFlow")}/>}
        </Heading>
        <Status data={data} ids={processes} empty={t("workbench.empty.flows")}/>
        {running.map(row => <a key={row.id + row.href} className="wb-row" href={row.href}>
          <span className={"wb-symbol wb-" + row.id}>{row.id === "sent" ? <ClipboardList size={18}/> : <Workflow size={18}/>}</span>
          <span className="wb-copy"><bdi>{row.title}</bdi><small>{row.detail}</small></span>
          <span className={"wb-tag wb-" + row.id}>{row.id === "sent" ? t("workbench.waiting") : t("workbench.running")}</span>
        </a>)}
      </section>}
      {has("groups") && <section aria-label={t("workbench.title.groups")}>
        <Heading title={t("workbench.title.groups")} href={data.groups?.rows.length === 0 ? "#/groups?browse=1" : links.groups}>
          <NewGroup empty={data.groups?.rows.length === 0}/>
        </Heading>
        <Status data={data} ids={["groups"]} empty={t("workbench.empty.groups")}/>
        {data.groups?.rows.slice(0, 5).map(row => <a className="wb-row" key={row.href} href={row.href}>
          <span className="wb-symbol wb-groups"><Users size={16}/></span>
          <bdi>{row.title}</bdi><small>{t("workbench.memberCount", { count: row.count! })}</small>
        </a>)}
      </section>}
    </aside>
  </main>;
}

function Week({ appointments, range }: { appointments: Row[]; range: WorkWindow }) {
  const t = useT();
  const locale = useLocale();
  const days = calendarDays(range.zone, range.now);
  const [selected, setSelected] = useState<string>();
  const byDate = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(days.today, i);
    return { date, at: days.start(date), rows: appointments.filter(row => days.day(Math.max(range.now, row.at!)) === date) };
  });
  const active = byDate.find(day => day.date === selected);
  const visible = active?.rows ?? appointments;
  return <>
    <div className="wb-week">
      {byDate.map(day => <button key={day.date} type="button" aria-pressed={active === day}
        title={displayDate(day.at, locale, { dateStyle: "long" })} onClick={() => setSelected(active === day ? undefined : day.date)}>
        <small>{displayDate(day.at, locale, { weekday: "narrow" })}</small>
        <span>{displayDate(day.at, locale, { day: "numeric" })}</span>
        <i className={day.rows.length ? "wb-dot" : ""}/>
      </button>)}
    </div>
    {!visible.length && <p>{t("workbench.noDay")}</p>}
    {visible.slice(0, 4).map((row, index) => <Agenda key={row.href} row={row} first={!index}/>)}
    {active && <button type="button" onClick={() => setSelected(undefined)}>{t("workbench.showWeek")}</button>}
  </>;
}

function Agenda({ row, first }: { row: Row; first: boolean }) {
  const t = useT();
  const locale = useLocale();
  const when = displayDate(row.at!, locale, { month: "short", day: "numeric", ...(row.end ? { hour: "numeric", minute: "2-digit" } : {}) });
  if (!first) return <a className="wb-row wb-event" href={row.href}><small>{when}</small><bdi>{row.title}</bdi></a>;
  return <div className="wb-next">
    <a href={row.href}>
      <time><Clock3 size={16} aria-hidden/>{when}{row.end ? " – " + displayDate(row.end, locale, { hour: "numeric", minute: "2-digit" }) : ""}</time>
      <strong>{row.title}</strong>
    </a>
    <div>
      {row.guests?.length ? <span className="wb-guests">
        {row.guests.slice(0, 3).map(guest => <Avatar key={guest.id} user={{ ...guest, name: guest.name! }} size={24}/>)}
        <small>{t("workbench.guests", { count: row.guests.length })}</small>
      </span> : <small>{row.detail}</small>}
      {row.meeting ? <a href={row.meeting} target="_blank" rel="noopener noreferrer">
      <Video size={16} aria-hidden/>{t("workbench.join")}</a> : <a href={row.href}>{t("workbench.details")}<ChevronRight size={14} aria-hidden/></a>}</div>
  </div>;
}

function Secretary() {
  const t = useT();
  const [text, setText] = useState("");
  return <form className="wb-secretary" onSubmit={event => {
    event.preventDefault();
    focusSecretaryComposer({ starter: text.trim() || t("workbench.prompt") });
    setText("");
  }}>
    <AgentEntryMark size={20}/>
    <input aria-label={t("workbench.ask")} placeholder={t("workbench.ask")} value={text} onChange={event => setText(event.target.value)}/>
    {!text && <button type="button" onClick={() => focusSecretaryComposer({ starter: t("workbench.prompt") })}>{t("workbench.plan")}</button>}
    <button type="submit" title={t("workbench.openDraft")} aria-label={t("workbench.openDraft")}><ArrowUp size={18} aria-hidden/></button>
  </form>;
}
