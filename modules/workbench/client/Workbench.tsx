import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { isSuiteEnabled, sessionScope, useModelsConfigured, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { CatalogThumbnail, coverMargins } from "@open-workspace/client-core/covers";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { displayNumber, displayTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { displayDate, formatWhen, type WorkspaceFile } from "@open-workspace/client-core/model";
import { filePath, ProductIcon } from "@open-workspace/client-core/shell";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { uploadIcon } from "@open-workspace/client-core/uploads";
import { ArrowUp, CalendarDays, ChevronRight, ClipboardList, Clock3, FileText, FolderKanban, Plus, RefreshCw, Users, Video, Workflow } from "@open-workspace/client-core/ui/icons";
import { EVENT_STORAGE_DAYS, type EventStorageDays } from "@open-workspace/core/event";
import { addDays, calendarDays } from "@open-workspace/intl/time";
import { categories, earliestDate, workWindow, type Category, type Period, type Recorded, type WorkWindow } from "./activity";
import { ActivityFeed, Communications, Metrics, ProjectWork, TimeSummary, useOverview } from "./Overview";
import { PeriodControl } from "./Periods";
import { ContactMenu, NewEvent, NewFile, NewGroup, NewLink, NewProject, NewTask, Reports } from "./Actions";
import { readers, fileActivity, recordedActivity, type Row, type Source, type Results } from "./sources";
import { Management } from "./Management";
import { managementSources } from "./responsibilities";
import { Distribution, CreatedFiles, ApprovedRequests } from "./Highlights";
import type { TaskState } from "./activity";
import "./workbench.css";

const links = {
  tasks: "#/calendar/tasks", calendar: "#/calendar", approvals: "#/approvals", drive: "#/recent",
  mail: "#/mail", chat: "#/chat", projects: "#/projects", flows: "#/flows", groups: "#/groups",
};
type Area = keyof typeof links;

export default function Workbench({ app, files, route }: AppPageProps) {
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
    const management = managementSources.filter(id => available(id) && (id !== "agents" && id !== "groups" ||
      session?.principal?.workspace?.role !== "guest" && session?.principal?.kind === "person" && !session.principal.via));
    return { areas: (Object.keys(links) as Area[]).filter(available), secretary: available("copilot"), management };
  }, [session]);
  const manage = new URLSearchParams(route.split("?")[1]).get("view") === "management";
  useEffect(() => setQuery(""), [manage]);
  return <PageSurface mode="workspace" app={app} className="wb-page" chrome={{ bodyClassName: "wb-body" }}
    barSearch={<SurfaceSearchBox label={t("workbench.search")} value={query} onChange={setQuery}/>}>
    {manage && session?.principal ? <Management key={JSON.stringify([sessionScope(session), enabled.management])}
      me={session.principal.user.id} files={files} sources={enabled.management} query={query} clearQuery={() => setQuery("")}/> :
      <Dashboard key={JSON.stringify([sessionScope(session), enabled.areas])} areas={enabled.areas} files={files}
        query={query} secretary={configured && !!enabled.secretary} requests={enabled.management.includes("requests")}/>}
  </PageSurface>;
}

function useWork(areas: Area[], period: Period, select: (value: Period) => void, requests: boolean) {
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
    const midnight = days.start(addDays(days.today, 1));
    const due = data.tasks?.rows.find(row => row.at !== undefined && row.at >= now && !row.overdue)?.at;
    const reset = window.setTimeout(() => setNow(Date.now()), Math.min(due ?? midnight, midnight) - Date.now() + 50);
    window.addEventListener("focus", fresh);
    document.addEventListener("visibilitychange", fresh);
    return () => {
      window.clearTimeout(reset);
      window.removeEventListener("focus", fresh);
      document.removeEventListener("visibilitychange", fresh);
    };
  }, [zone, now, data.tasks]);
  useEffect(() => {
    const controller = new AbortController();
    const recorded = areas.filter((id): id is Recorded => ["tasks", "drive", "approvals", "chat"].includes(id));
    const read = readers(range, me, locale, t, controller.signal, recorded);
    const queue: Source[] = areas.filter(id => id !== "drive");
    queue.unshift("evidence");
    if (areas.includes("approvals")) queue.push("sent", "approved");
    if (areas.includes("calendar")) queue.push("agenda", "insights");
    if (areas.includes("mail")) queue.push("outbox");
    if (requests) queue.push("requests");
    setData(current => ({ ...current, tasks: undefined, evidence: undefined, approved: undefined, calendar: undefined, insights: undefined, mail: undefined, outbox: undefined }));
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
  }, [range, areas, me, locale, t, select, requests]);
  return { data, range, retention, refreshing, refresh: () => setNow(Date.now()) };
}

function Status({ data, ids, empty }: { data: Results; ids: Source[]; empty: string }) {
  const t = useT();
  if (ids.some(id => data[id] === null)) return <p role="status">{t("workbench.unavailable")}</p>;
  if (ids.some(id => data[id] === undefined)) return <LoadingBar label={t("workbench.loading")}/>;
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

interface Props { areas: Area[]; files: WorkspaceFile[]; query: string; secretary: boolean; requests: boolean }

function Dashboard({ areas, files, query, secretary, requests }: Props) {
  const t = useT();
  const locale = useLocale();
  const [period, setPeriod] = useState<Period>("week");
  const { data, range, retention, refreshing, refresh } = useWork(areas, period, setPeriod, requests);
  const [adding, setAdding] = useState<"plain" | "dated">();
  const [state, setState] = useState<TaskState>();
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(12);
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
  const todo = pending.filter(id => state ? id === "tasks" : filter === "all" || filter === id);
  const tagged = (ids: Source[], limit: number) => ids.flatMap(id =>
    (data[id]?.rows ?? []).slice(0, limit).map(row => ({ ...row, id })));
  const total = (ids: Source[]) => {
    const count = ids.reduce((n, id) => n + (data[id]?.rows.length ?? 0), 0);
    if (!count) return undefined;
    return displayNumber(count) + (ids.some(id => !data[id] || data[id]?.truncated) ? "+" : "");
  };
  const filtered = state && data.tasks?.distribution?.[state];
  const tasks = state ? (filtered ?? []).map(row => ({ ...row, id: "tasks" as const })) : tagged(todo, Infinity).sort((a, b) => Number(!!b.overdue) - Number(!!a.overdue)
    || (a.at ?? Infinity) - (b.at ?? Infinity));
  const running = tagged(processes, Infinity);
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
      {!found.length && (refreshing ? <LoadingBar label={t("workbench.loading")}/> : <p>{t("workbench.noMatch")}</p>)}
    </main>;
  }
  const changePeriod = (value: Period) => { refresh(); setPeriod(value); setState(undefined); setLimit(12); setProject(undefined); setCategory("all"); };
  const full = has("tasks") && has("calendar") && has("drive") && has("projects") && channels.length && processes.length;
  const projectTitles = new Map<string, string>();
  for (const project of data.projects?.projects ?? []) {
    for (const resource of project.resources) if (!projectTitles.has(resource)) projectTitles.set(resource, project.title);
  }
  const stats = { data, enabled, summary, selected: category, choose: setCategory };
  function showActivity(category: Category | "all", project?: string) {
    setProject(project);
    setCategory(category);
    requestAnimationFrame(() => {
      const feed = document.getElementById("wb-activity");
      feed?.focus({ preventScroll: true });
      feed?.scrollIntoView({ block: "start" });
    });
  }
  return <main className="wb-main" aria-label={t("workbench.title")}>
    <header className="wb-heading">
      <h1>{t("workbench.overview")}</h1>
      <time>{displayDate(range.now, locale, { month: "long", day: "numeric", weekday: "long" })}</time>
      <a className="wb-management-link" href="#/workbench?view=management">
        <Users size={16} aria-hidden/>{t("workbench.manage.title")}
        {(data.requests?.pendingReview || data.groups?.pendingReview) &&
          <span className="wb-duty-indicator" role="img" aria-label={t("workbench.manage.pending")}/>}
      </a>
      <PeriodControl days={retention} value={period} range={range} select={changePeriod}/>
      <button type="button" className="wb-refresh" disabled={refreshing} onClick={refresh}>
        <RefreshCw size={16} aria-hidden/>{t("workbench.refresh")}
      </button>
    </header>
    {!!enabled.length && <Metrics data={data} summary={summary} enabled={enabled}/>}
    <div className={"wb-board" + (full ? " wb-full" : "")}>
      {has("tasks") && <Distribution data={data} range={range} selected={state}
        select={value => { setLimit(12); setState(value); setAdding(undefined); setFilter("all"); }}
        add={() => {
          if (range.dueThrough < range.today) changePeriod("today");
          setState(undefined);
          setFilter("all");
          setAdding("dated");
        }}/>}
      {!!pending.length && <section id="wb-pending" className="wb-pending" aria-label={t("workbench.pending")}>
        <Heading title={state ? t("workbench.filtered", { state: t(`workbench.state.${state}`) }) : t("workbench.pending")}
          count={filtered ? displayNumber(filtered.length) : total(todo)}>
          {state ? <button type="button" onClick={() => setState(undefined)}>{t("workbench.backPending")}</button> : pending.length > 1 && <SelectControl aria-label={t("workbench.filter")} value={filter} onChange={event => { setFilter(event.target.value); setLimit(12); }}>
            <option value="all">{t("workbench.allWork")}</option>
            {pending.map(id => <option key={id} value={id}>{t(`workbench.title.${id}`)}</option>)}
          </SelectControl>}
          {has("tasks") && <button type="button" className="wb-add" aria-expanded={!!adding} title={t("workbench.newTask")}
            aria-label={t("workbench.newTask")} onClick={() => { setFilter("all"); setState(undefined); setAdding(adding ? undefined : "plain"); }}>
            <Plus size={18} aria-hidden/>{!adding && !tasks.length && data.tasks && t("workbench.newTask")}
          </button>}
        </Heading>
        {adding ? <NewTask key={adding} initialDue={adding === "dated" ? range.today : undefined}
          close={() => setAdding(undefined)} refresh={refresh}/> : filtered ? !filtered.length && <p>{t("workbench.clear")}</p> : <Status data={data} ids={todo} empty={t("workbench.clear")}/>}
        <div className="wb-todos" key={state ?? filter}>
          {tasks.slice(0, limit).map(row => <a key={row.id + row.href} href={row.href} className="wb-row">
            <span className={"wb-tag wb-" + row.id}>{state ? t(`workbench.state.${state}`) : row.id === "tasks" ? t("workbench.task") : t("workbench.approval")}</span>
            <span className="wb-copy"><bdi>{row.title}</bdi>
              {row.resource && <small>{projectTitles.get(row.resource)}</small>}</span>
            <small className={row.overdue ? "wb-late" : ""}>{row.detail}</small>
          </a>)}
          {tasks.length > limit && <button type="button" onClick={() => setLimit(value => value + 24)}>{t("workbench.loadMore")}</button>}
        </div>
        <div className="wb-channel-links">{pending.map(id => <a key={id} href={links[id]}>
          {t(`workbench.title.${id}`)}<ChevronRight size={14} aria-hidden/>
        </a>)}</div>
      </section>}
      {has("calendar") && <section className="wb-agenda" aria-label={t("workbench.title.calendar")}>
        <Heading title={t("workbench.title.calendar")}>
          <NewEvent empty={data.agenda?.rows.length === 0}/>
          <a href={links.calendar} aria-label={t("workbench.title.calendar")}><CalendarDays size={18} aria-hidden/></a>
        </Heading>
        <Status data={data} ids={["agenda"]} empty={t("workbench.empty.calendar")}/>
        {data.agenda && data.agenda.rows.length > 0 && <Week range={range} appointments={data.agenda.rows}/>}
      </section>}
      {has("drive") && <section className="wb-recent" aria-label={t("workbench.title.drive")}>
        <Heading title={t("workbench.title.drive")} href={catalog.recent.length ? links.drive : undefined}>
          <CreatedFiles personal={personal} range={range} data={data}/>
          <NewFile empty={!catalog.recent.length}/>
        </Heading>
        {!catalog.recent.length
          ? <Explore href="#/files" icon={<FileText size={20}/>} title={t("workbench.openDrive")} hint={t("workbench.empty.drive")}/>
          : <div className="wb-files">
          {catalog.recent.map(file => {
            const Upload = file.kind === "upload" ? uploadIcon(file) : undefined;
            return <a key={file.id} href={filePath(file)} title={file.name}>
              <div className="wb-file">
                {Upload ? <Upload size={18} aria-hidden/> : <ProductIcon kind={file.kind} size={18}/>}
                <bdi>{file.name}</bdi>
              </div>
              <div className="wb-cover" data-padded={coverMargins(file)}>
                <CatalogThumbnail file={file}>
                  <span className="file-cover-icon">{Upload ? <Upload size={40} aria-hidden/> : <ProductIcon kind={file.kind} size={40}/>}</span>
                </CatalogThumbnail>
              </div>
              <small>{formatWhen(file.openedAt!, locale)}</small>
            </a>;
          })}
        </div>}
      </section>}
      {!!channels.length && <section className="wb-inbox" aria-label={t("workbench.contact")}>
        <Heading title={t("workbench.contact")}>
          <ContactMenu data={data} channels={channels}/>
        </Heading>
        <Communications summary={summary} data={data} channels={channels}/>
      </section>}
      {has("projects") && <section className="wb-portfolio" aria-label={t("workbench.title.projects")}>
        <Heading title={t("workbench.title.projects")} href={data.projects?.rows.length ? links.projects : undefined}>
          <NewProject empty={data.projects?.rows.length === 0}/>
        </Heading>
        {data.projects?.rows.length === 0
          ? <Explore href={links.projects} icon={<FolderKanban size={20}/>} title={t("workbench.browseProjects")} hint={t("workbench.empty.projects")}/>
          : <Status data={data} ids={["projects"]} empty={t("workbench.empty.projects")}/>}
        <ProjectWork summary={summary} data={data} focus={href => showActivity("all", href)}/>
      </section>}
      {!!processes.length && <section className="wb-flows-panel" aria-label={t("workbench.processes")}>
        <Heading title={t("workbench.processes")} count={total(processes)} href={has("flows") ? links.flows : links.approvals}>
          {has("approvals") && <ApprovedRequests range={range} data={data}/>}
          {has("flows") && <NewLink href="#/flows?create=flow" empty={!running.length && !!data.flows} label={t("workbench.newFlow")}/>}
        </Heading>
        <Status data={data} ids={processes} empty={t("workbench.empty.flows")}/>
        <div className="wb-runs">{running.map(row => <a key={row.id + row.href} className="wb-row" href={row.href}>
          <span className={"wb-symbol wb-" + row.id}>{row.id === "sent" ? <ClipboardList size={18}/> : <Workflow size={18}/>}</span>
          <span className="wb-copy"><bdi>{row.title}</bdi><small>{row.detail}</small></span>
          <span className={"wb-tag wb-" + row.id}>{row.id === "sent" ? t("workbench.waiting") : t("workbench.running")}</span>
        </a>)}</div>
      </section>}
    </div>
    <div className="wb-primary">
      {!areas.length && <p>{t("workbench.noApps")}</p>}
      {!!enabled.length && <ActivityFeed key={[range.start, range.end, project, category].join("/")} {...stats}
        project={project} chooseProject={setProject}
        reviewLast={period === "week" && !refreshing && !summary.recent.length ? () => changePeriod("lastWeek") : undefined}
        footer={secretary && <Reports summary={summary} data={data} enabled={enabled} period={period} busy={refreshing}/>}/>}
      {secretary && <Secretary/>}
    </div>
    <aside className="wb-side">
      {has("calendar") && <TimeSummary summary={summary}/>}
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
  const [limit, setLimit] = useState(12);
  const byDate = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(days.today, i);
    return { date, at: days.start(date), rows: appointments.filter(row => days.day(Math.max(range.now, row.at!)) === date) };
  });
  const active = byDate.find(day => day.date === selected);
  const visible = active?.rows ?? appointments;
  return <>
    <div className="wb-week">
      {byDate.map(day => <button key={day.date} type="button" aria-pressed={active === day}
        title={displayDate(day.at, locale, { dateStyle: "long" })} onClick={() => { setLimit(12); setSelected(active === day ? undefined : day.date); }}>
        <small>{displayDate(day.at, locale, { weekday: "narrow" })}</small>
        <span>{displayDate(day.at, locale, { day: "numeric" })}</span>
        <i className={day.rows.length ? "wb-dot" : ""}/>
      </button>)}
    </div>
    {!visible.length && <p>{t("workbench.noDay")}</p>}
    <div className="wb-events" key={selected ?? range.today}>
      {visible.slice(0, limit).map((row, index) => <Agenda key={row.href} row={row} first={!index}/>)}
      {visible.length > limit && <button type="button" onClick={() => setLimit(value => value + 12)}>{t("workbench.loadMore")}</button>}
    </div>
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
        {row.guests.slice(0, 3).map(guest => <PersonChip key={guest.id} id={guest.id} name={guest.name} size={24} avatarOnly/>)}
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
