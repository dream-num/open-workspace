import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { atLeastAccess, type CalendarEvent, type CalendarSummary, type FreeBusy } from "@open-workspace/calendar-contracts";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { appName, type AppPageProps } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { HelpDialog, SettingsDialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { serverStatus } from "@open-workspace/client-core/server";
import { AppsLauncher, ProductIcon } from "@open-workspace/client-core/shell";
import { ArrowDropDown, Check, ChevronLeft, ChevronRight, CircleHelp, Menu, Search, Settings, X } from "@open-workspace/client-core/ui/icons";
import type { WeekDay } from "@open-workspace/core/localization";
import * as api from "./api";
import { EventCard, QuickEvent, ScopeDialog, type Draft } from "./dialogs";
import { viewTitle, zoneOffsetLabel } from "./format";
import { MiniMonth } from "./MiniMonth";
import { Side } from "./Side";
import { rangeOf, step, time, today, views, type ViewKind } from "./time";
import { AgendaView, MonthView, TimeGrid, type Busy } from "./views";
import "./calendar.css";

const Editor = lazy(() => import("./Editor"));
const CalendarSettings = lazy(() => import("./CalendarSettings"));

/*
 * Open Calendar (L1), after Google Calendar (docs/ui/calendar.md): the bar with Today, the arrows, the title, the
 * view menu and the switch to Tasks; the side column with Create, the small month, "Search for people", My
 * calendars and Other calendars; the day, week, month and schedule views; the dialog that makes an event where the
 * grid was clicked or dragged, the card that shows one, and the page "More options" opens. Its address says what it
 * shows, as Google Calendar's does: #/calendar/r/week/2026/11/20.
 */

export interface Route { view: ViewKind; date?: string; edit?: string; settings?: string }
export function parseRoute(route: string): Route {
  const parts = route.split("/").slice(2);
  if (parts[0] !== "r") return { view: "week" };
  if (parts[1] === "eventedit") return { view: "week", edit: parts[2] ?? "new" };
  if (parts[1] === "settings" && parts[2] === "calendar" && parts[3]) return { view: "week", settings: decodeURIComponent(parts[3]) };
  const view = views.includes(parts[1] as ViewKind) ? parts[1] as ViewKind : "week";
  const date = parts.length >= 5 && /^\d{4}$/.test(parts[2]) ? `${parts[2]}-${parts[3].padStart(2, "0")}-${parts[4].padStart(2, "0")}` : undefined;
  return { view, ...(date ? { date } : {}) };
}
export const routeOf = (view: ViewKind, date: string) => `#/calendar/r/${view}/${date.slice(0, 4)}/${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

type Opened = { kind: "event"; event: CalendarEvent; anchor: DOMRect } | { kind: "draft"; draft: Draft; anchor: DOMRect } | undefined;
type Asking = { kind: "edit" | "delete"; event: CalendarEvent; run: (scope: "this" | "following" | "all") => Promise<void> } | undefined;

export default function Calendar({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const preferences = useLocalizationPreferences();
  const zone = preferences?.context.timeZone ?? deviceTimeZone();
  const formatLocale = preferences?.context.formatLocale ?? locale;
  const firstDay = (preferences?.context.firstDayOfWeek ?? 7) as WeekDay;
  const where = parseRoute(route);
  const date = where.date ?? today(zone);
  const view = where.view;
  const range = useMemo(() => rangeOf(view, date, zone, firstDay), [view, date, zone, firstDay]);

  const [available, setAvailable] = useState<boolean | undefined>(undefined);
  const [calendars, setCalendars] = useState<CalendarSummary[]>([]);
  const [settings, setSettings] = useState<api.Settings>();
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [busy, setBusy] = useState<Busy[]>([]);
  const [failure, setFailure] = useState("");
  const [drawer, setDrawer] = useState(true);
  const [opened, setOpened] = useState<Opened>();
  const [asking, setAsking] = useState<Asking>();
  const [dialog, setDialog] = useState<"settings" | "help" | undefined>();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<CalendarEvent[] | undefined>();
  const [draftForEditor, setDraftForEditor] = useState<Draft>();
  const generation = useRef(0);

  const loadCalendars = useCallback(async () => {
    const [list, chosen] = await Promise.all([api.calendars(), api.settings()]);
    setCalendars(list);
    setSettings(chosen);
    return list;
  }, []);
  const loadEvents = useCallback(async (list: CalendarSummary[]) => {
    const asked = ++generation.current;
    const shown = list.filter((calendar) => calendar.shown);
    const readable = shown.filter((calendar) => atLeastAccess(calendar.access, "details")).map((calendar) => calendar.id);
    const busyOnly = shown.filter((calendar) => calendar.access === "freeBusy");
    const [answer, blocks] = await Promise.all([
      api.listEvents({ calendars: readable, from: range.from, to: range.to, timeZone: zone }),
      busyOnly.length ? api.freeBusy([...new Set(busyOnly.map((calendar) => calendar.owner.id))], range.from, range.to) : Promise.resolve([] as FreeBusy[]),
    ]);
    if (asked !== generation.current) return;
    setEvents(answer);
    setBusy(busyOnly.flatMap((calendar) => (blocks.find((entry) => entry.person.id === calendar.owner.id)?.busy ?? []).map((block) => ({ ...block, calendar }))));
  }, [range.from, range.to, zone]);
  // What could not be loaded is kept as the reason, and put into words where it is shown.
  const [loadFailure, setLoadFailure] = useState("");
  const reload = useCallback(async () => {
    try {
      setLoadFailure("");
      await loadEvents(await loadCalendars());
    } catch (error) {
      setLoadFailure(error instanceof Error ? error.message : String(error));
    }
  }, [loadCalendars, loadEvents]);

  useEffect(() => { void serverStatus().then((status) => setAvailable(Boolean(status?.ok && (status.modules as Record<string, unknown>).calendar))); }, []);
  useEffect(() => { if (available) void reload(); }, [available, reload]);
  useLiveEvents(available ? ["created", "updated", "deleted", "responded"].map((kind) => `calendar.event.${kind}`) : [], () => { void reload(); }, () => { void reload(); });

  const go = (nextView: ViewKind, nextDate: string) => { window.location.hash = routeOf(nextView, nextDate); };
  const primary = calendars.find((calendar) => calendar.primary && calendar.access === "owner");
  const colorOf = (event: CalendarEvent) => event.color ?? calendars.find((calendar) => calendar.id === event.calendar)?.color ?? primary?.color ?? "#039be5";
  const writable = calendars.filter((calendar) => atLeastAccess(calendar.access, "edit"));

  // The keys Google Calendar has: t today, d w m a the views, j/n and k/p the next and previous, c to create.
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.ctrlKey || event.metaKey || event.altKey || target?.closest("input, textarea, select, [contenteditable=true], [role=dialog]")) return;
      const key = event.key.toLowerCase();
      const byKey: Record<string, ViewKind> = { d: "day", w: "week", m: "month", a: "agenda" };
      if (key === "t") go(view, today(zone));
      else if (byKey[key]) go(byKey[key], date);
      else if (key === "j" || key === "n") go(view, step(view, date, 1));
      else if (key === "k" || key === "p") go(view, step(view, date, -1));
      else if (key === "c" && primary) {
        setDraftForEditor(undefined);
        window.location.hash = "#/calendar/r/eventedit";
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });

  const runSearch = async (text: string) => {
    if (!text.trim()) { setFound(undefined); return; }
    const readable = calendars.filter((calendar) => calendar.shown && atLeastAccess(calendar.access, "details")).map((calendar) => calendar.id);
    const from = rangeOf("day", today(zone), zone, firstDay).from;
    const back = time.addToInstant(from, -180 * 86_400_000);
    const ahead = time.addToInstant(from, 200 * 86_400_000);
    setFound(await api.listEvents({ calendars: readable, from: back, to: ahead, timeZone: zone, query: text }));
  };

  const openDraft = (draft: Draft, anchor: DOMRect) => setOpened({ kind: "draft", draft, anchor });
  const openEvent = (event: CalendarEvent, anchor: DOMRect) => setOpened({ kind: "event", event, anchor });
  const recurringThen = (kind: "edit" | "delete", event: CalendarEvent, run: (scope: "this" | "following" | "all") => Promise<void>) => {
    if (event.seriesId || event.recurrence) setAsking({ kind, event, run });
    else void run("all").catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)));
  };
  const moveEvent = (event: CalendarEvent, changes: api.EventChanges) => recurringThen("edit", event, async (scope) => {
    await api.updateEvent(event.id, changes, event.seriesId ? scope : undefined);
    await reload();
  });

  if (where.edit) {
    return <div className="cal cal-editor-page">
      <Suspense fallback={null}>
        <Editor id={where.edit === "new" ? undefined : where.edit} draft={draftForEditor} zone={zone} locale={formatLocale} calendars={writable} settings={settings}
          onDone={(saved) => { setDraftForEditor(undefined); window.location.hash = routeOf(view, saved?.start.slice(0, 10) ?? date); }}
          ask={(kind, event, run) => recurringThen(kind, event, run)}/>
      </Suspense>
      {asking && <ScopeDialog kind={asking.kind} onCancel={() => setAsking(undefined)} onChoose={async (scope) => { const run = asking.run; setAsking(undefined); await run(scope); }}/>}
    </div>;
  }

  const title = viewTitle(formatLocale, range.days, view === "month" ? date : undefined);
  const viewLabel = t(`calendar.view.${view}`);
  return <div className={`cal ${drawer ? "" : "cal-drawer-closed"}`}>
    <header className="cal-bar">
      <button type="button" className="cal-icon" aria-label={t("calendar.mainMenu")} title={t("calendar.mainMenu")} aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>
      <a className="cal-logo" href="#/calendar"><ProductIcon kind={app.id} size={40}/><span>{appName(app, locale)}</span></a>
      {searching ? <form className="cal-search" role="search" onSubmit={(event) => { event.preventDefault(); void runSearch(query); }}>
        <button type="button" className="cal-icon" aria-label={t("calendar.closeSearch")} title={t("calendar.closeSearch")} onClick={() => { setSearching(false); setQuery(""); setFound(undefined); }}><ChevronLeft size={24}/></button>
        <input autoFocus type="search" aria-label={t("calendar.search")} placeholder={t("calendar.search")} value={query} onChange={(event) => setQuery(event.target.value)}/>
        <button type="submit" className="cal-icon" aria-label={t("calendar.search")} title={t("calendar.search")}><Search size={22}/></button>
      </form> : <>
        <button type="button" className="cal-today" title={t("calendar.todayTitle")} onClick={() => go(view, today(zone))}>{t("calendar.today")}</button>
        <button type="button" className="cal-icon cal-arrow" aria-label={t("calendar.previous", { view })} title={t("calendar.previous", { view })} onClick={() => go(view, step(view, date, -1))}><ChevronLeft size={24}/></button>
        <button type="button" className="cal-icon cal-arrow" aria-label={t("calendar.next", { view })} title={t("calendar.next", { view })} onClick={() => go(view, step(view, date, 1))}><ChevronRight size={24}/></button>
        <h1 className="cal-title">{title}</h1>
      </>}
      <div className="cal-bar-end">
        {!searching && <button type="button" className="cal-icon" aria-label={t("calendar.search")} title={t("calendar.search")} onClick={() => setSearching(true)}><Search size={24}/></button>}
        <button type="button" className="cal-icon" aria-label={t("calendar.support")} title={t("calendar.support")} onClick={() => setDialog("help")}><CircleHelp size={24}/></button>
        <button type="button" className="cal-icon" aria-label={t("calendar.settings")} title={t("calendar.settings")} onClick={() => setDialog("settings")}><Settings size={24}/></button>
        <ViewMenu view={view} label={viewLabel} onChoose={(next) => go(next, date)}/>
        <div className="cal-switch" role="group" aria-label={t("calendar.switch.label")}>
          <button type="button" aria-pressed="true" title={t("calendar.switch.calendar")}><Check size={18}/><span>{t("calendar.switch.calendar")}</span></button>
          <button type="button" aria-pressed="false" disabled title={t("calendar.switch.tasksLater")} aria-label={t("calendar.switch.tasksLabel")}>{t("calendar.switch.tasks")}</button>
        </div>
        <AppsLauncher current={app.id}/>
        <AccountMenu/>
      </div>
    </header>
    {drawer && <Side t={t} locale={formatLocale} zone={zone} firstDay={firstDay} date={date} today={today(zone)} calendars={calendars} primary={primary}
      onDate={(next) => go(view === "agenda" ? "agenda" : view, next)} onChanged={() => void reload()}
      onCreate={(anchor) => openDraft({ start: `${date}T09:00:00`, minutes: settings?.defaultEventMinutes ?? 60, allDay: false }, anchor)}
      MiniMonth={MiniMonth}/>}
    <main className="cal-main" aria-label={title}>
      {available === false && <p className="cal-note" role="status">{t("calendar.needsServer")}</p>}
      {loadFailure && <p className="cal-note cal-error" role="alert">{t("calendar.loadFailed", { reason: loadFailure })}</p>}
      {failure && <p className="cal-note cal-error" role="alert">{failure}<button type="button" className="cal-icon" aria-label={t("calendar.close")} onClick={() => setFailure("")}><X size={18}/></button></p>}
      {found ? <AgendaView t={t} locale={formatLocale} zone={zone} days={[...new Set(found.map((event) => dayOf(event, zone)))].sort()} events={found} colorOf={colorOf}
          today={today(zone)} onOpen={openEvent} heading={t("calendar.results", { count: found.length, query })}/>
        : view === "month" ? <MonthView t={t} locale={formatLocale} zone={zone} days={range.days} month={date.slice(0, 7)} today={today(zone)} events={events} colorOf={colorOf}
          onDay={(day) => go("day", day)} onOpen={openEvent} onCreate={(day, anchor) => openDraft({ start: day, minutes: 0, allDay: true }, anchor)}/>
        : view === "agenda" ? <AgendaView t={t} locale={formatLocale} zone={zone} days={range.days} events={events} colorOf={colorOf} today={today(zone)} onOpen={openEvent}/>
        : <TimeGrid t={t} locale={formatLocale} zone={zone} zoneLabel={zoneOffsetLabel(zone, range.days[0])} days={range.days} today={today(zone)} events={events} busy={busy} colorOf={colorOf}
          onDay={(day) => go("day", day)} onOpen={openEvent} onMove={moveEvent} draft={opened?.kind === "draft" ? opened.draft : undefined}
          onCreate={(draft, anchor) => openDraft({ ...draft, minutes: draft.minutes || settings?.defaultEventMinutes || 60 }, anchor)}/>}
    </main>
    {opened?.kind === "draft" && <QuickEvent t={t} locale={formatLocale} zone={zone} draft={opened.draft} anchor={opened.anchor} calendars={writable} primary={primary}
      onClose={() => setOpened(undefined)} onSaved={async () => { setOpened(undefined); await reload(); }}
      onMore={(draft) => { setOpened(undefined); setDraftForEditor(draft); window.location.hash = "#/calendar/r/eventedit"; }}/>}
    {opened?.kind === "event" && <EventCard t={t} locale={formatLocale} zone={zone} event={opened.event} anchor={opened.anchor} color={colorOf(opened.event)}
      calendar={calendars.find((calendar) => calendar.id === opened.event.calendar) ?? (opened.event.myResponse ? primary : undefined)}
      onClose={() => setOpened(undefined)}
      onEdit={() => { setOpened(undefined); window.location.hash = `#/calendar/r/eventedit/${encodeURIComponent(opened.event.id)}`; }}
      onDelete={() => { const event = opened.event; setOpened(undefined); recurringThen("delete", event, async (scope) => { await api.deleteEvent(event.id, event.seriesId ? scope : undefined); await reload(); }); }}
      onRespond={async (response) => { const event = opened.event; await api.respond(event.id, response, event.seriesId ? "all" : undefined); setOpened(undefined); await reload(); }}/>}
    {asking && <ScopeDialog kind={asking.kind} onCancel={() => setAsking(undefined)}
      onChoose={async (scope) => { const run = asking.run; setAsking(undefined); try { await run(scope); } catch (error) { setFailure(error instanceof CapabilityRefusal || error instanceof Error ? error.message : String(error)); } }}/>}
    {where.settings && <Suspense fallback={null}><CalendarSettings id={where.settings} calendars={calendars} onClose={() => { window.location.hash = routeOf(view, date); void reload(); }}/></Suspense>}
    {dialog === "settings" && <SettingsDialog onClose={() => setDialog(undefined)}/>}
    {dialog === "help" && <HelpDialog onClose={() => setDialog(undefined)}/>}
  </div>;
}

/** The day an event starts on the person's clock, for grouping search results. */
const dayOf = (event: CalendarEvent, zone: string) => event.allDay ? event.start : time.dateOf(event.startInstant!, zone);

function ViewMenu({ view, label, onChoose }: { view: ViewKind; label: string; onChoose: (view: ViewKind) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open]);
  const keys: Record<ViewKind, string> = { day: "D", week: "W", month: "M", agenda: "A" };
  return <div className="cal-view" ref={holder}>
    <button type="button" className="cal-outlined" aria-haspopup="menu" aria-expanded={open} aria-label={t("calendar.view.menu", { view: label })} onClick={() => setOpen(!open)}>
      <span>{label}</span><ArrowDropDown size={20}/>
    </button>
    {open && <div className="cal-menu" role="menu">
      {views.map((entry) => <button key={entry} type="button" role="menuitemradio" aria-checked={entry === view} onClick={() => { setOpen(false); onChoose(entry); }}>
        <span>{t(`calendar.view.${entry}`)}</span><kbd>{keys[entry]}</kbd>
      </button>)}
    </div>}
  </div>;
}
