import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { ManagedBooking } from "@open-workspace/calendar-contracts/booking";
import { BookingManagement } from "./BookingManagement";
import { useSession } from "@open-workspace/client-core/account";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { Building, CalendarDays, ChartColumn, ChevronLeft, ChevronRight, Compass, EllipsisVertical, Globe, House, ListChecks, Mail, Menu, Plus, X } from "@open-workspace/client-core/ui/icons";
import type { Instant, PlainDate, WeekDay } from "@open-workspace/core/localization";
import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import { createTimeService, dateOf, localMilliseconds, parsePlainDate } from "@open-workspace/intl/time";
import { calendarApi, members, shareGroups, type BusyAnswer, type CalendarView, type EventView, type Member, type Occurrence, type ResolvedWorkLocation } from "./api";
import { AppointmentSchedules } from "./AppointmentSchedules";
import { EventDetails, NewCalendarDialog, SharingDialog } from "./Dialogs";
import { DiscoverCalendarsDialog } from "./DiscoverCalendarsDialog";
import { EventDialog, type Draft } from "./EventDialog";
import { EventsFromMailDialog } from "./EventsFromMailDialog";
import { ExternalCalendarsDialog } from "./ExternalCalendarsDialog";
import { dateText, datesText, hourText, offsetLabel, timeText } from "./format";
import { calendarEventHref, dateOfCalendarEvent, findMatchingOccurrence, parseCalendarEventRoute } from "./knowledge-navigation";
import { daysOf, inAllDayRow, layOut, monthDays, onDate, placeOf, routeOf, step, type Place, type View } from "./layout";
import { Tasks } from "./Tasks";
import { dueMarks, movedBlock, movedDue, placedBlock, tasksPlace } from "./tasks-layout";
import { TimeInsightsDialog } from "./TimeInsightsDialog";
import { DueMark, TodoBlock, type GridMove } from "./TodoMarks";
import { TodoPanel, type TodoDraft } from "./TodoPanel";
import { todosApi, type Todo, type TodoList } from "./todos";
import { WorkLocationDialog } from "./WorkLocationDialog";
import "./calendar.css";
import "./booking.css";

/*
 * Calendar, laid out as Google Calendar (docs/ui/calendar.md): the bar with Today, the arrows, the period and the
 * view; on the left Create, the small month, people whose free and busy to show, and the calendars; the grid of a day,
 * a week or a month on a white panel. An hour is 48px; today's date sits in a filled circle; the time now is a red
 * line. Everything shown comes from the calendar's capabilities, and changes made elsewhere arrive live (K2).
 */

const HOUR = 48;
const time = createTimeService();
const hidden = (owner: string) => `ow.calendar.hidden.${owner}`;
/** Which of Calendar and Tasks a person was in last, as Google Calendar remembers it (CAL-001). */
const modeKey = (owner: string) => `ow.calendar.mode.${owner}`;
const doneKey = (owner: string) => `ow.calendar.tasks.done.${owner}`;

type Dialog =
  | { kind: "new"; draft: Draft }
  | { kind: "details"; occurrence: Occurrence; highlighted?: boolean }
  | { kind: "edit"; event: EventView; occurrence: Occurrence }
  | { kind: "sharing"; calendar: CalendarView }
  | { kind: "newCalendar" }
  | { kind: "discover" }
  | { kind: "workLocation"; date: PlainDate }
  | { kind: "insights" }
  | { kind: "mailEvents" }
  | { kind: "externalCalendars" }
  | { kind: "appointments"; create?: true }
  | { kind: "todo"; todo?: Todo; draft?: TodoDraft };

/** Someone whose free and busy is drawn beside one's own events. */
interface Other { id: string; name: string; answer?: BusyAnswer }

async function signedBooking(action: "get" | "cancel", booking: string) {
  try { return await callCapability<ManagedBooking>("calendar.booking." + action, { booking }); }
  catch (error) {
    if (error instanceof CapabilityRefusal && ["forbidden", "not_found", "invalid_input"].includes(error.code)) throw 404;
    throw error;
  }
}

export default function Calendar(props: AppPageProps) {
  const session = useSession();
  const [, , view, booking] = props.route.split("?")[0].split("/");
  if (view === "booking") {
    return <main className="cb-guest"><BookingManagement key={[session?.principal?.workspace?.id, session?.principal?.user.id, booking].join("/")}
      reference={booking ?? ""} request={signedBooking} signedIn/></main>;
  }
  return <CalendarGrid {...props}/>;
}

function CalendarGrid({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const me = who?.principal?.user.id ?? "";
  const preferences = useLocalizationPreferences();
  const zone = preferences?.context.timeZone ?? deviceTimeZone();
  const firstDay = (preferences?.context.firstDayOfWeek ?? 7) as WeekDay;
  const today = time.today(zone);
  const place = placeOf(route, today);
  const tasks = tasksPlace(route);
  const calendarAnchor = useMemo(() => parseCalendarEventRoute(route), [route]);
  const invite = useMemo(() => new URLSearchParams(route.split("?")[1] ?? "").get("invite")?.trim() || undefined, [route]);
  // The switch is remembered: Open Calendar opened without a page opens where the person was last.
  useEffect(() => {
    if (!me) return;
    if (tasks) localStorage.setItem(modeKey(me), "tasks");
    else if (route.split("?")[0].split("/").length > 2 || invite || calendarAnchor) localStorage.setItem(modeKey(me), "calendar");
    else if (localStorage.getItem(modeKey(me)) === "tasks") location.replace("#/calendar/tasks");
  }, [route, me, tasks !== undefined, invite, calendarAnchor !== undefined]);
  const days = useMemo(() => daysOf(place, firstDay), [place.view, place.date, firstDay]);
  const from = time.dayBounds(days[0], zone).start, to = time.dayBounds(days[days.length - 1], zone).end;
  const windowKey = `${from}|${to}`;
  const [drawer, setDrawer] = useState(() => window.matchMedia?.("(min-width: 900px)").matches ?? true);
  const [calendars, setCalendars] = useState<CalendarView[]>([]);
  const [calendarsReady, setCalendarsReady] = useState(false);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(hidden(me)) ?? "[]") as string[]));
  const [occurrences, setOccurrences] = useState<Occurrence[]>([]);
  const [occurrencesWindow, setOccurrencesWindow] = useState("");
  const [others, setOthers] = useState<Other[]>([]);
  const [directory, setDirectory] = useState<Member[]>([]);
  const [search, setSearch] = useState("");
  const [dialog, setDialog] = useState<Dialog>();
  const [highlightedOccurrenceId, setHighlightedOccurrenceId] = useState<string>();
  const [anchorProblem, setAnchorProblem] = useState<string>();
  const openedEvent = useRef("");
  const activeAnchorRoute = useRef("");
  useEffect(() => {
    if (!calendarAnchor) {
      const wasAnchorRoute = activeAnchorRoute.current !== "";
      openedEvent.current = "";
      activeAnchorRoute.current = "";
      setHighlightedOccurrenceId(undefined);
      setAnchorProblem(undefined);
      if (wasAnchorRoute) setDialog((previous) => (previous?.kind === "details" ? undefined : previous));
      return;
    }
    if (openedEvent.current === route) return;
    if (activeAnchorRoute.current !== route) {
      activeAnchorRoute.current = route;
      setHighlightedOccurrenceId(undefined);
      setAnchorProblem(undefined);
      setDialog((previous) => (previous?.kind === "details" ? undefined : previous));
    }
    let active = true;
    void (async () => {
      let targetCalendarId = calendarAnchor.calendarId;
      let targetEventId = calendarAnchor.eventId;
      let targetOccurrence = calendarAnchor.occurrence;

      if (calendarAnchor.passageId) {
        try {
          const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: calendarAnchor.passageId });
          if (!active) return;
          if (passage.anchor.kind !== "calendarEvent") {
            openedEvent.current = route;
            setDialog(undefined);
            setHighlightedOccurrenceId(undefined);
            setAnchorProblem(t("calendar.anchor.unavailable"));
            return;
          }
          targetCalendarId = passage.anchor.calendarId;
          targetEventId = passage.anchor.eventId;
          targetOccurrence = passage.anchor.occurrence;
        } catch {
          if (!active) return;
          openedEvent.current = route;
          setDialog(undefined);
          setHighlightedOccurrenceId(undefined);
          setAnchorProblem(t("calendar.anchor.unavailable"));
          return;
        }
      }

      if (!targetEventId) return;
      const match = findMatchingOccurrence(occurrences, {
        calendarId: targetCalendarId,
        eventId: targetEventId,
        occurrence: targetOccurrence,
      });
      if (match) {
        if (!active) return;
        openedEvent.current = route;
        setAnchorProblem(undefined);
        if (calendarAnchor.anchor) {
          setUnchecked((previous) => {
            if (!previous.has(match.calendar)) return previous;
            const next = new Set(previous);
            next.delete(match.calendar);
            localStorage.setItem(hidden(me), JSON.stringify([...next]));
            return next;
          });
          setHighlightedOccurrenceId(match.id);
        } else {
          setHighlightedOccurrenceId(undefined);
        }
        setDialog({ kind: "details", occurrence: match, highlighted: calendarAnchor.anchor });
        return;
      }

      if (occurrencesWindow !== windowKey) return;

      // Not in the currently displayed window: verify live read rights and resolve the event's date.
      try {
        const loaded = await calendarApi.event(targetEventId);
        if (!active) return;
        if (loaded.hidden || (targetCalendarId && loaded.calendar !== targetCalendarId)) {
          openedEvent.current = route;
          setDialog(undefined);
          setHighlightedOccurrenceId(undefined);
          if (calendarAnchor.anchor) setAnchorProblem(t("calendar.anchor.unavailable"));
          return;
        }
        const targetDate = dateOfCalendarEvent(loaded, zone, targetOccurrence);
        if (targetDate && !days.includes(targetDate)) {
          location.replace(calendarEventHref(
            { kind: "calendarEvent", calendarId: loaded.calendar, eventId: loaded.id, ...(targetOccurrence ? { occurrence: targetOccurrence } : {}) },
            { timeZone: zone, passageId: calendarAnchor.passageId },
          ));
          return;
        }
        openedEvent.current = route;
        setDialog(undefined);
        setHighlightedOccurrenceId(undefined);
        if (calendarAnchor.anchor) setAnchorProblem(t("calendar.anchor.unavailable"));
      } catch {
        if (!active) return;
        openedEvent.current = route;
        setDialog(undefined);
        setHighlightedOccurrenceId(undefined);
        if (calendarAnchor.anchor) setAnchorProblem(t("calendar.anchor.unavailable"));
      }
    })();
    return () => { active = false; };
  }, [route, calendarAnchor, occurrences, occurrencesWindow, windowKey, days, zone, me, t]);
  const placeDateRef = useRef(place.date);
  placeDateRef.current = place.date;
  useEffect(() => {
    if (!invite || !calendarsReady) return;
    let active = true;
    void Promise.all([members(), shareGroups()]).then(([people, allGroups]) => {
      if (!active) return;
      const lowered = invite.toLowerCase();
      const person = people.find((member) => member.email?.toLowerCase() === lowered || member.userId.toLowerCase() === lowered);
      const group = !person ? allGroups.find((entry) => entry.email?.toLowerCase() === lowered || entry.id.toLowerCase() === lowered) : undefined;
      const attendee = person
        ? { id: person.userId, name: person.name }
        : group
          ? { id: group.id, name: group.name }
          : { id: invite, name: invite };
      setDialog({ kind: "new", draft: { date: placeDateRef.current, attendees: [attendee] } });
      if (typeof window !== "undefined") {
        const [hashPath, hashSearch] = window.location.hash.split("?");
        if (hashSearch) {
          const params = new URLSearchParams(hashSearch);
          if (params.has("invite")) {
            params.delete("invite");
            const remaining = params.toString();
            window.history.replaceState(null, "", remaining ? `${hashPath}?${remaining}` : hashPath);
            window.dispatchEvent(new Event("hashchange"));
          }
        }
      }
    });
    return () => { active = false; };
  }, [invite, calendarsReady]);
  const [snack, setSnack] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [mini, setMini] = useState(place.date);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [todoLists, setTodoLists] = useState<TodoList[]>([]);
  /** Why the to-dos cannot be shown, when the server has no to-dos module or the organization turned it off. */
  const [todosOff, setTodosOff] = useState<string>();
  const [showDone, setShowDone] = useState(() => localStorage.getItem(doneKey(me)) !== "hidden");
  const [creating, setCreating] = useState(false);
  const [myLocations, setMyLocations] = useState<Map<string, ResolvedWorkLocation>>(() => new Map());
  useEffect(() => setMini(place.date), [place.date]);

  const go = (next: Partial<Place>) => { location.hash = routeOf({ ...place, ...next }); };
  const loadCalendars = useCallback(() => void calendarApi.calendars().then(
    (found) => { setCalendars(found); setCalendarsReady(true); },
    (failure: Error) => { setProblem(failure.message); setCalendarsReady(true); },
  ), []);
  const firstVisibleDay = days[0], lastVisibleDay = days[days.length - 1];
  const loadLocations = useCallback(() => {
    void calendarApi.workLocations({ from: firstVisibleDay, to: lastVisibleDay }).then((res) => {
      const mine = res.people.find((p) => p.person === me)?.locations ?? res.people[0]?.locations ?? [];
      setMyLocations(new Map(mine.map((loc) => [loc.date, loc])));
    }, () => setMyLocations(new Map()));
  }, [firstVisibleDay, lastVisibleDay, me]);
  // Only the latest answer is shown: one for days no longer shown, or overtaken by a newer read, is dropped.
  const eventsAsked = useRef(0);
  const todosAsked = useRef(0);
  const load = useCallback(() => {
    const asked = ++eventsAsked.current;
    void calendarApi.events({ from, to, timeZone: zone }).then((found) => { if (asked !== eventsAsked.current) return; setOccurrences(found); setOccurrencesWindow(windowKey); setProblem(undefined); },
      (failure: Error) => { if (asked === eventsAsked.current) { setOccurrencesWindow(windowKey); setProblem(failure.message); } });
  }, [from, to, zone, windowKey]);
  const loadTodos = useCallback(() => {
    if (tasks) return;
    const asked = ++todosAsked.current;
    void todosApi.items({ from, to, timeZone: zone }).then((found) => { if (asked !== todosAsked.current) return; setTodos(found); setTodosOff(undefined); },
      (failure: { code?: string; message: string }) => setTodosOff(failure.code === "not_found" || failure.code === "not_enabled" ? t("calendar.tasks.off") : failure.message));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, zone, tasks !== undefined]);
  useEffect(loadCalendars, [loadCalendars]);
  useEffect(load, [load]);
  useEffect(loadLocations, [loadLocations]);
  useEffect(loadTodos, [loadTodos]);
  useEffect(() => { void todosApi.lists().then(setTodoLists, () => setTodoLists([])); }, [dialog?.kind]);
  useEffect(() => { void members().then((found) => setDirectory(found.filter((member) => member.userId !== me))); }, [me]);
  // Free and busy of the people chosen, and of calendars shared for free and busy only, for the days shown.
  const freeBusyCalendars = calendars.filter((calendar) => calendar.access === "freeBusy" && !unchecked.has(calendar.id));
  const [shared, setShared] = useState<BusyAnswer[]>([]);
  const othersKey = others.map((other) => other.id).join(",");
  useEffect(() => {
    if (!others.length) return;
    void calendarApi.freeBusy({ people: others.map((other) => other.id), from, to, timeZone: zone }).then((answers) =>
      setOthers((current) => current.map((other) => ({ ...other, answer: answers.find((answer) => answer.person === other.id) }))), () => undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [othersKey, from, to, zone]);
  const sharedKey = freeBusyCalendars.map((calendar) => calendar.id).join(",");
  useEffect(() => {
    if (!sharedKey) { setShared([]); return; }
    void calendarApi.freeBusy({ calendars: sharedKey.split(","), from, to, timeZone: zone }).then(setShared, () => setShared([]));
  }, [sharedKey, from, to, zone]);
  // A change heard live reads the days shown when the read starts, not those shown when the change was heard.
  const loadNow = useRef(load);
  loadNow.current = load;
  const loadTodosNow = useRef(loadTodos);
  loadTodosNow.current = loadTodos;
  const loadLocationsNow = useRef(loadLocations);
  loadLocationsNow.current = loadLocations;
  const soon = useRef<number>(undefined);
  useLiveEvents(["calendar.*"], () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; loadNow.current(); loadCalendars(); loadLocationsNow.current(); }, 150);
  });
  // A to-do finished, moved or planned anywhere, on any device, shows here within the live channel's delay (CAL-030).
  const todosSoon = useRef<number>(undefined);
  useLiveEvents(["todos.*"], () => {
    if (todosSoon.current !== undefined) return;
    todosSoon.current = window.setTimeout(() => { todosSoon.current = undefined; loadTodosNow.current(); }, 150);
  }, loadTodos);
  useEffect(() => () => window.clearTimeout(todosSoon.current), []);
  useEffect(() => () => window.clearTimeout(soon.current), []);
  useEffect(() => { if (!snack) return; const timer = window.setTimeout(() => setSnack(undefined), 4000); return () => window.clearTimeout(timer); }, [snack]);

  const toggle = (id: string) => {
    const next = new Set(unchecked);
    if (next.has(id)) next.delete(id); else next.add(id);
    setUnchecked(next);
    localStorage.setItem(hidden(me), JSON.stringify([...next]));
  };
  const shown = occurrences.filter((occurrence) => occurrence.invited || !unchecked.has(occurrence.calendar));
  const busyBlocks = [...others.flatMap((other) => (other.answer?.busy ?? []).map((span, index) => ({ id: `${other.id}/${index}`, who: other.name, ...span }))),
    ...shared.flatMap((answer) => (answer.busy ?? []).map((span, index) => ({ id: `${answer.calendar}/${index}`, who: calendars.find((calendar) => calendar.id === answer.calendar)?.name ?? answer.calendar, ...span })))];
  const toLocal = (at: Instant) => time.toLocal(at, zone);
  const saved = (message: string) => { setDialog(undefined); setSnack(message); load(); loadLocations(); loadTodos(); };
  const shownTodos = todos.filter((todo) => showDone || todo.state !== "done");
  const failed = (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure));
  const todoActions = {
    open: (todo: Todo) => setDialog({ kind: "todo", todo }),
    complete: (todo: Todo) => void (todo.state === "done" ? todosApi.reopen(todo.id) : todosApi.complete(todo.id))
      .then(() => { setSnack(todo.state === "done" ? t("calendar.tasks.reopened") : t("calendar.tasks.completed")); loadTodos(); },
        // With open steps, the panel asks whether to finish them (CAL-006).
        () => setDialog({ kind: "todo", todo })),
    // Dragging or stretching a block plans it again; its due date stays (CAL-021, LAT-03).
    schedule: (todo: Todo, move: GridMove) => {
      const next = movedBlock(time, todo.planned!, zone, move);
      void todosApi.schedule(todo.id, next.start, next.end, next.timeZone).then(() => { setSnack(t("calendar.tasks.rescheduled")); loadTodos(); }, failed);
    },
    // Dragging a Due mark is the one way the calendar moves a due date; the block stays (CAL-020).
    moveDue: (todo: Todo, move: GridMove) => {
      const next = movedDue(time, todo.due!, zone, move);
      void todosApi.update(todo.id, next).then(() => { setSnack(t("calendar.tasks.dueMoved")); loadTodos(); }, failed);
    },
  };
  const toggleDone = () => { const next = !showDone; setShowDone(next); localStorage.setItem(doneKey(me), next ? "shown" : "hidden"); };
  const mine = calendars.filter((calendar) => calendar.owner.id === me);
  const canSchedule = mine.length > 0 && who?.principal?.workspace?.role !== "guest";
  const theirs = calendars.filter((calendar) => calendar.owner.id !== me);

  const title = place.view === "month" ? dateText(place.date, locale, { month: "long", year: "numeric" })
    : place.view === "day" ? dateText(place.date, locale, { month: "long", day: "numeric", year: "numeric" })
    : datesText(days[0], days[6], locale, { month: "long", year: "numeric" });
  const viewNames: Record<View, string> = { day: t("calendar.view.day"), week: t("calendar.view.week"), month: t("calendar.view.month") };

  const switcher = <div className="cal-switch" role="group" aria-label={t("calendar.tasks.switch")}>
    <a href={routeOf(place)} className={tasks ? "" : "chosen"} aria-current={tasks ? undefined : "page"} aria-label={t("calendar.calendar")} title={t("calendar.calendar")}><CalendarDays size={20}/></a>
    {todosOff
      ? <span className="cal-switch-off" aria-disabled="true" aria-label={`${t("calendar.tasks.title")}: ${todosOff}`} title={todosOff}><ListChecks size={20}/></span>
      : <a href="#/calendar/tasks" className={tasks ? "chosen" : ""} aria-current={tasks ? "page" : undefined} aria-label={t("calendar.tasks.title")} title={t("calendar.tasks.title")}><ListChecks size={20}/></a>}
  </div>;
  const navigation = tasks ? <div className="cal-nav">
    <h1 className="cal-period">{t("calendar.tasks.title")}</h1>
    {switcher}
  </div> : <div className="cal-nav">
    <button type="button" className="cal-round" aria-label={t("calendar.mainMenu")} title={t("calendar.mainMenu")} aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>
    <button type="button" className="cal-today" onClick={() => go({ date: today })}>{t("calendar.today")}</button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.previous.${place.view}`)} title={t(`calendar.previous.${place.view}`)} onClick={() => go({ date: step(place, -1) })}><ChevronLeft size={20}/></button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.next.${place.view}`)} title={t(`calendar.next.${place.view}`)} onClick={() => go({ date: step(place, 1) })}><ChevronRight size={20}/></button>
    <h1 className="cal-period">{title}</h1>
    <select className="cal-view" aria-label={t("calendar.view")} value={place.view} onChange={(change) => go({ view: change.target.value as View })}>
      {(["day", "week", "month"] as const).map((view) => <option key={view} value={view}>{viewNames[view]}</option>)}
    </select>
    {switcher}
  </div>;

  const miniDays = monthDays(mini, firstDay);
  const miniMonth = parsePlainDate(mini).month;
  const weekDays = daysOf({ view: "week", date: today }, firstDay);
  const addOther = () => {
    const text = search.trim().toLowerCase();
    const found = directory.find((member) => member.name.toLowerCase() === text || member.email?.toLowerCase() === text || member.userId.toLowerCase() === text);
    if (found && !others.some((other) => other.id === found.userId)) setOthers([...others, { id: found.userId, name: found.name }]);
    setSearch("");
  };

  if (tasks) {
    return <div className="cal-page">
      <ProductBar app={app} navigation={navigation}/>
      <Tasks me={me} zone={zone} item={tasks.item} list={tasks.list} anchor={tasks.anchor} passage={tasks.passage} onOpenItem={(id) => {
        // The employee may already have left the task while a confirmation was saving.
        if (location.hash.slice(1) === route) location.hash = id ? `#/calendar/tasks/item/${encodeURIComponent(id)}` : "#/calendar/tasks";
      }}/>
    </div>;
  }

  return <div className={`cal-page ${drawer ? "with-drawer" : ""}`}>
    <ProductBar app={app} navigation={navigation}/>
    <div className="cal-body">
      {drawer && <aside className="cal-side" aria-label={t("calendar.sidePanel")}>
        <div className="cal-create-place">
          <button type="button" className="cal-create" aria-haspopup="menu" aria-expanded={creating} onClick={() => setCreating(!creating)}><Plus size={24}/>{t("calendar.create")}</button>
          {creating && <div className="cal-create-menu" role="menu" aria-label={t("calendar.create")}>
            <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "new", draft: { date: place.date } }); }}>{t("calendar.createEvent")}</button>
            <button type="button" role="menuitem" disabled={Boolean(todosOff)} title={todosOff} onClick={() => { setCreating(false); setDialog({ kind: "todo", draft: { date: place.date } }); }}>{t("calendar.createTask")}</button>
            <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "workLocation", date: place.date }); }}>{t("calendar.workloc.title")}</button>
            {canSchedule && <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "appointments", create: true }); }}>{t("calendar.schedule.new")}</button>}
          </div>}
        </div>
        <section className="cal-mini" aria-label={t("calendar.smallMonth")}>
          <div className="cal-mini-head">
            <span>{dateText(mini, locale, { month: "long", year: "numeric" })}</span>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.previous.month")} onClick={() => setMini(step({ view: "month", date: mini }, -1))}><ChevronLeft size={18}/></button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.next.month")} onClick={() => setMini(step({ view: "month", date: mini }, 1))}><ChevronRight size={18}/></button>
          </div>
          <div className="cal-mini-grid" role="grid">
            <div role="row" className="cal-mini-row">{weekDays.map((day) => <span role="columnheader" key={day}>{dateText(day, locale, { weekday: "narrow" })}</span>)}</div>
            {Array.from({ length: miniDays.length / 7 }, (_, week) => <div role="row" key={week} className="cal-mini-row">
              {miniDays.slice(week * 7, week * 7 + 7).map((day) => <button key={day} role="gridcell" type="button"
                className={`${day === today ? "today" : ""} ${day === place.date ? "chosen" : ""} ${parsePlainDate(day).month !== miniMonth ? "outside" : ""}`}
                aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" })} aria-current={day === today ? "date" : undefined}
                onClick={() => go({ date: day })}>{parsePlainDate(day).day}</button>)}
            </div>)}
          </div>
        </section>
        <div className="cal-people">
          <input list="cal-people" type="search" aria-label={t("calendar.searchPeople")} placeholder={t("calendar.searchPeople")} value={search}
            onChange={(change) => setSearch(change.target.value)} onKeyDown={(key) => { if (key.key === "Enter" && !composing(key)) { key.preventDefault(); addOther(); } }}/>
          <datalist id="cal-people">{directory.map((member) => <option key={member.userId} value={member.name}>{member.email}</option>)}</datalist>
          {others.length > 0 && <ul aria-label={t("calendar.peopleShown")}>{others.map((other) => {
            const loc = other.answer?.workingLocations?.find((entry) => entry.date === place.date) ?? other.answer?.workingLocations?.[0];
            const locLabel = loc ? (loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`)) : undefined;
            return <li key={other.id}>
              <span>{other.name}{locLabel ? ` · ${locLabel}` : ""}</span>{other.answer?.error && <span className="cal-muted"> · {t("calendar.notShared")}</span>}
              <button type="button" className="cal-round tiny" aria-label={t("calendar.hidePerson", { name: other.name })} onClick={() => setOthers(others.filter((entry) => entry.id !== other.id))}><X size={14}/></button>
            </li>;
          })}</ul>}
        </div>
        <section className="cal-tools-list" aria-label={t("calendar.toolsHeading")}>
          <button type="button" className="cal-side-tool" onClick={() => setDialog({ kind: "insights" })}><ChartColumn size={16} aria-hidden/> {t("calendar.insights.title")}</button>
          <button type="button" className="cal-side-tool" onClick={() => setDialog({ kind: "workLocation", date: place.date })}><House size={16} aria-hidden/> {t("calendar.workloc.title")}</button>
          <button type="button" className="cal-side-tool" onClick={() => setDialog({ kind: "mailEvents" })}><Mail size={16} aria-hidden/> {t("calendar.mail.title")}</button>
          <button type="button" className="cal-side-tool" onClick={() => setDialog({ kind: "externalCalendars" })}><Globe size={16} aria-hidden/> {t("calendar.coex.title")}</button>
        </section>
        {canSchedule && <section className="cal-list" aria-label={t("calendar.schedule.pages")}>
          <h2><button type="button" className="cal-pages-button" onClick={() => setDialog({ kind: "appointments" })}>{t("calendar.schedule.pages")}</button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.schedule.create")} onClick={() => setDialog({ kind: "appointments", create: true })}><Plus size={18}/></button></h2>
        </section>}
        <CalendarList heading={t("calendar.myCalendars")} calendars={mine} unchecked={unchecked} onToggle={toggle} onSettings={(calendar) => setDialog({ kind: "sharing", calendar })}/>
        {!todosOff && <label className="cal-show-done"><input type="checkbox" checked={showDone} onChange={toggleDone}/>{t("calendar.tasks.showCompleted")}</label>}
        <CalendarList heading={t("calendar.otherCalendars")} calendars={theirs} unchecked={unchecked} onToggle={toggle}
          action={<span className="cal-list-actions">
            <button type="button" className="cal-round tiny" aria-label={t("calendar.team.browseTitle")} title={t("calendar.team.browseTitle")} onClick={() => setDialog({ kind: "discover" })}><Compass size={18}/></button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.createCalendar")} title={t("calendar.createCalendar")} onClick={() => setDialog({ kind: "newCalendar" })}><Plus size={18}/></button>
          </span>}/>
      </aside>}
      <main className="cal-panel" aria-label={title}>
        {problem && <p className="cal-problem" role="alert">{problem}</p>}
        {anchorProblem && <p className="cal-problem" role="alert" data-anchor-status="unavailable">{anchorProblem}</p>}
        {place.view === "month"
          ? <MonthGrid days={days} month={parsePlainDate(place.date).month} today={today} occurrences={shown} highlightedOccurrenceId={highlightedOccurrenceId} todos={shownTodos} locations={myLocations} onWorkLocation={(day) => setDialog({ kind: "workLocation", date: day })} onTodo={todoActions.open} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })} onOpen={(occurrence) => setDialog({ kind: "details", occurrence })}
            onNew={(day) => setDialog({ kind: "new", draft: { date: day, allDay: true } })}/>
          : <TimeGrid days={days} today={today} occurrences={shown} highlightedOccurrenceId={highlightedOccurrenceId} todos={shownTodos} locations={myLocations} onWorkLocation={(day) => setDialog({ kind: "workLocation", date: day })} todoActions={todoActions} busy={busyBlocks} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })} onOpen={(occurrence) => setDialog({ kind: "details", occurrence })}
            onNew={(draft) => setDialog({ kind: "new", draft })}/>}
      </main>
    </div>
    {snack && <div className="cal-snackbar" role="status">{snack}<button type="button" className="cal-round tiny" aria-label={t("calendar.close")} onClick={() => setSnack(undefined)}><X size={16}/></button></div>}
    {dialog?.kind === "new" && <EventDialog key={JSON.stringify([dialog.draft.date, dialog.draft.minutes, dialog.draft.allDay, dialog.draft.attendees])} me={me} draft={dialog.draft} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)} onSaved={saved}/>}
    {dialog?.kind === "edit" && <EventDialog me={me} event={dialog.event} occurrence={dialog.occurrence} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)} onSaved={saved}/>}
    {dialog?.kind === "details" && <EventDetails occurrence={dialog.occurrence} highlighted={dialog.highlighted} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)}
      onEdit={(event) => setDialog({ kind: "edit", event, occurrence: dialog.occurrence })} onDeleted={saved}/>}
    {dialog?.kind === "sharing" && <SharingDialog calendar={dialog.calendar} onClose={() => setDialog(undefined)} onChanged={loadCalendars}/>}
    {dialog?.kind === "appointments" && canSchedule && <AppointmentSchedules calendars={mine} zone={zone} create={dialog.create} onClose={() => setDialog(undefined)}/>}
    {dialog?.kind === "newCalendar" && <NewCalendarDialog onClose={() => setDialog(undefined)} onMade={() => { setDialog(undefined); loadCalendars(); }}/>}
    {dialog?.kind === "discover" && <DiscoverCalendarsDialog onClose={() => setDialog(undefined)} onChanged={() => { loadCalendars(); load(); }}/>}
    {dialog?.kind === "workLocation" && <WorkLocationDialog date={dialog.date} onClose={() => setDialog(undefined)} onSaved={saved}/>}
    {dialog?.kind === "insights" && <TimeInsightsDialog from={from} to={to} zone={zone} onClose={() => setDialog(undefined)}/>}
    {dialog?.kind === "mailEvents" && <EventsFromMailDialog zone={zone} onClose={() => setDialog(undefined)} onSynced={(msg) => { setSnack(msg); load(); }}/>}
    {dialog?.kind === "externalCalendars" && <ExternalCalendarsDialog onClose={() => setDialog(undefined)} onChanged={(msg) => { setSnack(msg); load(); }}/>}
    {dialog?.kind === "todo" && <TodoPanel key={dialog.todo?.id ?? "new"} todo={dialog.todo} draft={dialog.draft} lists={todoLists} zone={zone} me={me}
      onClose={() => setDialog(undefined)} onChanged={(message, keepOpen) => { if (keepOpen) { setSnack(message); loadTodos(); } else saved(message); }}/>}
  </div>;
}

function CalendarList({ heading, calendars, unchecked, onToggle, onSettings, action }: {
  heading: string; calendars: CalendarView[]; unchecked: Set<string>; onToggle: (id: string) => void; onSettings?: (calendar: CalendarView) => void; action?: ReactNode;
}) {
  const t = useT();
  return <section className="cal-list" aria-label={heading}>
    <h2>{heading}{action}</h2>
    <ul>{calendars.map((calendar) => <li key={calendar.id} style={{ "--calendar": calendar.color } as CSSProperties}>
      <label><input type="checkbox" checked={!unchecked.has(calendar.id)} onChange={() => onToggle(calendar.id)}/>
        <span>{calendar.name}</span>{calendar.access === "freeBusy" && <span className="cal-muted"> · {t("calendar.level.freeBusy")}</span>}</label>
      {onSettings && calendar.access === "manage" && <button type="button" className="cal-round tiny" aria-label={t("calendar.settingsFor", { name: calendar.name })}
        title={t("calendar.settingsFor", { name: calendar.name })} onClick={() => onSettings(calendar)}><EllipsisVertical size={18}/></button>}
    </li>)}</ul>
  </section>;
}

/** An occurrence as a chip: its title, or "Busy" for a private one the viewer sees only as busy. */
function useLabel() {
  const t = useT();
  return (occurrence: Occurrence) => occurrence.hidden ? t("calendar.busy") : occurrence.title || t("calendar.noTitle");
}

interface TodoActions { open: (todo: Todo) => void; complete: (todo: Todo) => void; schedule: (todo: Todo, move: GridMove) => void; moveDue: (todo: Todo, move: GridMove) => void }

function TimeGrid({ days, today, occurrences, highlightedOccurrenceId, todos, locations, onWorkLocation, todoActions, busy, toLocal, zone, locale, onDay, onOpen, onNew }: {
  days: PlainDate[]; today: PlainDate; occurrences: Occurrence[]; highlightedOccurrenceId?: string; todos: Todo[]; locations: Map<string, ResolvedWorkLocation>; onWorkLocation: (day: PlainDate) => void;
  todoActions: TodoActions; busy: { id: string; who: string; start: Instant; end: Instant }[];
  toLocal: (at: Instant) => string; zone: string; locale: string; onDay: (day: PlainDate) => void; onOpen: (occurrence: Occurrence) => void; onNew: (draft: Draft) => void;
}) {
  const t = useT();
  const label = useLabel();
  const hasLocation = days.some((d) => locations.has(d));
  const locText = (loc: ResolvedWorkLocation) => loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`);
  // Planned blocks share the day's width with events, side by side as Google Calendar draws a task beside an event.
  const { bars, blocks } = layOut<Occurrence | ReturnType<typeof placedBlock>>([...occurrences, ...todos.filter((todo) => todo.planned).map(placedBlock)], days, toLocal);
  const marks = dueMarks(todos.filter((todo) => todo.state !== "pending"), days, toLocal);
  const columns = useRef<HTMLDivElement>(null);
  const columnWidth = () => (columns.current?.getBoundingClientRect().width ?? 700) / days.length;
  // Due dates go under the all-day events, one row each in their day.
  const dueRows = new Map<number, number>();
  const dueRow = (column: number) => { const row = dueRows.get(column) ?? 0; dueRows.set(column, row + 1); return row; };
  const dateMarks = marks.dates.map((mark) => ({ ...mark, row: dueRow(mark.column) }));
  const busyLayout = layOut(busy.map((span) => ({ ...span, time: { kind: "instant" as const, start: span.start, end: span.end } })), days, toLocal);
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 60_000); return () => window.clearInterval(timer); }, []);
  // The grid opens at the start of a working morning, as Google Calendar scrolls it.
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 7 * HOUR; }, []);
  const nowLocal = toLocal(new Date(now).toISOString());
  const nowMinutes = (localMilliseconds(nowLocal) - localMilliseconds(`${dateOf(nowLocal)}T00:00:00`)) / 60_000;
  const lanes = Math.max(0, ...bars.map((bar) => bar.lane + 1));
  const rows = lanes + Math.max(0, ...[...dueRows.values()]);
  const slot = (day: PlainDate) => (click: MouseEvent<HTMLDivElement>) => {
    if (click.target !== click.currentTarget) return;
    const minutes = Math.floor((click.nativeEvent.offsetY / HOUR) * 2) * 30;
    onNew({ date: day, minutes: Math.min(minutes, 23 * 60) });
  };
  return <div className="cal-time" role="grid" aria-label={t("calendar.calendar")} style={{ "--days": days.length } as CSSProperties}>
    <div className="cal-heads" role="row">
      <span className="cal-gutter cal-zone" role="rowheader">{offsetLabel(zone, new Date(now))}</span>
      {days.map((day) => <div key={day} role="columnheader" className={`cal-head ${day === today ? "today" : ""}`}>
        <span className="cal-weekday">{dateText(day, locale, { weekday: "short" })}</span>
        <button type="button" className="cal-date" aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} aria-current={day === today ? "date" : undefined}
          onClick={() => onDay(day)}>{parsePlainDate(day).day}</button>
      </div>)}
    </div>
    {hasLocation && <div className="cal-workloc-row" role="row" aria-label={t("calendar.workloc.title")}>
      <span className="cal-gutter" aria-hidden/>
      <div className="cal-workloc-days" role="gridcell">
        {days.map((day) => {
          const loc = locations.get(day);
          return <div key={day} className="cal-workloc-cell">
            {loc && <button type="button" className="cal-workloc-badge" data-testid={`workloc-${day}`} onClick={() => onWorkLocation(day)}>
              {loc.kind === "home" ? <House size={12} aria-hidden/> : <Building size={12} aria-hidden/>}
              <span>{locText(loc)}</span>
            </button>}
          </div>;
        })}
      </div>
    </div>}
    <div className="cal-allday" role="row" style={{ minHeight: Math.max(1, rows) * 24 + 4 }} aria-label={t("calendar.allDayRow")}>
      <span className="cal-gutter" aria-hidden/>
      <div className="cal-allday-days" role="gridcell">
        {days.map((day, index) => <div key={day} className="cal-allday-cell" style={{ gridColumn: index + 1 }} onClick={() => onNew({ date: day, allDay: true })}/>)}
        {bars.map((bar) => "todo" in bar.occurrence ? null : <button key={`${bar.occurrence.id}`} type="button" className="cal-bar" onClick={() => onOpen(bar.occurrence as Occurrence)}
          data-event-id={bar.occurrence.event} data-occurrence-start={bar.occurrence.start} data-anchor-highlight={highlightedOccurrenceId === bar.occurrence.id ? "true" : undefined}
          style={{ gridColumn: `${bar.first + 1} / span ${bar.span}`, gridRow: bar.lane + 1, "--event": bar.occurrence.color } as CSSProperties}
          aria-label={`${label(bar.occurrence)}, ${bar.occurrence.time.kind === "allDay" ? t("calendar.allDay") : timeText(bar.occurrence.start, zone, locale)}`}>{label(bar.occurrence)}</button>)}
        {dateMarks.map((mark) => <DueMark key={`due:${mark.todo.id}`} todo={mark.todo} timed={false} hour={HOUR} zone={zone} columnWidth={columnWidth}
          style={{ gridColumn: mark.column + 1, gridRow: lanes + mark.row + 1 }} onOpen={() => todoActions.open(mark.todo)} onMove={(move) => todoActions.moveDue(mark.todo, move)}/>)}
      </div>
    </div>
    <div className="cal-scroll" ref={scroller} role="rowgroup" tabIndex={0} aria-label={t("calendar.timeGrid")}>
      <div className="cal-hours" aria-hidden>{Array.from({ length: 24 }, (_, hour) => <span key={hour}>{hour ? hourText(hour, locale) : ""}</span>)}</div>
      <div className="cal-columns" ref={columns} role="row">
        {days.map((day) => <div key={day} className="cal-column" role="gridcell" aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} onClick={slot(day)}>
          {busyLayout.blocks.filter((block) => block.day === day).map((block) => <div key={block.occurrence.id} className="cal-busy" role="note" style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 }}
            aria-label={t("calendar.personBusy", { name: (block.occurrence as unknown as { who: string }).who })}>{(block.occurrence as unknown as { who: string }).who}</div>)}
          {blocks.filter((block) => block.day === day).map((block) => {
            if ("todo" in block.occurrence) {
              const { todo } = block.occurrence;
              return <TodoBlock key={`todo:${todo.id}/${day}`} todo={todo} hour={HOUR} zone={zone} columnWidth={columnWidth} short={block.bottom - block.top < 45}
                style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 - 2, left: `calc(${block.column} * (100% - 8px) / ${block.columns})`, width: `calc((100% - 8px) / ${block.columns})` }}
                onOpen={() => todoActions.open(todo)} onComplete={() => todoActions.complete(todo)} onMove={(move) => todoActions.schedule(todo, move)}/>;
            }
            const occurrence = block.occurrence;
            const short = block.bottom - block.top < 45;
            const start = timeText(occurrence.start, zone, locale), end = timeText(occurrence.end, zone, locale);
            return <button key={`${occurrence.id}/${day}`} type="button" className={`cal-event ${short ? "short" : ""} ${occurrence.invited ? "invited" : ""}`} onClick={() => onOpen(occurrence)}
              data-event-id={occurrence.event} data-occurrence-start={occurrence.start} data-anchor-highlight={highlightedOccurrenceId === occurrence.id ? "true" : undefined}
              style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 - 2, left: `calc(${block.column} * (100% - 8px) / ${block.columns})`,
                width: `calc((100% - 8px) / ${block.columns})`, "--event": occurrence.color } as CSSProperties}
              aria-label={`${label(occurrence)}, ${start} – ${end}`}>
              <span className="cal-event-title">{label(occurrence)}</span>{short ? <span>, {start}</span> : <span className="cal-event-time">{start} – {end}</span>}
            </button>;
          })}
          {marks.times.filter((mark) => mark.day === day).map((mark) => <DueMark key={`due:${mark.todo.id}`} todo={mark.todo} timed hour={HOUR} zone={zone} columnWidth={columnWidth}
            style={{ top: mark.minutes * HOUR / 60 }} onOpen={() => todoActions.open(mark.todo)} onMove={(move) => todoActions.moveDue(mark.todo, move)}/>)}
          {day === today && <div className="cal-now" style={{ top: nowMinutes * HOUR / 60 }} aria-hidden/>}
        </div>)}
      </div>
    </div>
  </div>;
}

function MonthGrid({ days, month, today, occurrences, highlightedOccurrenceId, todos, locations, onWorkLocation, onTodo, toLocal, zone, locale, onDay, onOpen, onNew }: {
  days: PlainDate[]; month: number; today: PlainDate; occurrences: Occurrence[]; highlightedOccurrenceId?: string; todos: Todo[]; locations: Map<string, ResolvedWorkLocation>; onWorkLocation: (day: PlainDate) => void;
  onTodo: (todo: Todo) => void; toLocal: (at: Instant) => string; zone: string; locale: string;
  onDay: (day: PlainDate) => void; onOpen: (occurrence: Occurrence) => void; onNew: (day: PlainDate) => void;
}) {
  const t = useT();
  const label = useLabel();
  const marks = dueMarks(todos.filter((todo) => todo.state !== "pending"), days, toLocal);
  const locText = (loc: ResolvedWorkLocation) => loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`);
  return <div className="cal-month" role="grid" style={{ "--weeks": days.length / 7 } as CSSProperties}>
    <div className="cal-month-heads" role="row">{days.slice(0, 7).map((day) => <span key={day} role="columnheader">{dateText(day, locale, { weekday: "short" })}</span>)}</div>
    {Array.from({ length: days.length / 7 }, (_, week) => <div key={week} role="row" className="cal-month-row">
      {days.slice(week * 7, week * 7 + 7).map((day) => {
        const here = onDate(occurrences, day, toLocal);
        const loc = locations.get(day);
        const { day: number, month: monthOf } = parsePlainDate(day);
        return <div key={day} role="gridcell" className={`cal-cell ${monthOf !== month ? "outside" : ""}`} onClick={(click) => { if (click.target === click.currentTarget) onNew(day); }}>
          <button type="button" className={`cal-cell-date ${day === today ? "today" : ""}`} aria-current={day === today ? "date" : undefined}
            aria-label={number === 1
              ? `${dateText(day, locale, { month: "short", day: "numeric" })}, ${dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })}`
              : dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} onClick={() => onDay(day)}>
            {number === 1 ? dateText(day, locale, { month: "short", day: "numeric" }) : number}
          </button>
          {loc && <button type="button" className="cal-workloc-badge cal-workloc-month" data-testid={`workloc-${day}`} onClick={() => onWorkLocation(day)}>
            {loc.kind === "home" ? <House size={12} aria-hidden/> : <Building size={12} aria-hidden/>}
            <span>{locText(loc)}</span>
          </button>}
          {here.slice(0, 3).map((occurrence) => <button key={occurrence.id} type="button" className={inAllDayRow(occurrence) ? "cal-bar" : "cal-chip"} onClick={() => onOpen(occurrence)}
            data-event-id={occurrence.event} data-occurrence-start={occurrence.start} data-anchor-highlight={highlightedOccurrenceId === occurrence.id ? "true" : undefined}
            style={{ "--event": occurrence.color } as CSSProperties} aria-label={`${label(occurrence)}, ${inAllDayRow(occurrence) ? t("calendar.allDay") : timeText(occurrence.start, zone, locale)}`}>
            {!inAllDayRow(occurrence) && <span className="cal-dot" aria-hidden/>}{!inAllDayRow(occurrence) && <span className="cal-chip-time">{timeText(occurrence.start, zone, locale)}</span>}{label(occurrence)}
          </button>)}
          {here.length > 3 && <button type="button" className="cal-more" onClick={() => onDay(day)}>{t("calendar.more", { count: here.length - 3 })}</button>}
          {[...marks.dates.filter((mark) => days[mark.column] === day), ...marks.times.filter((mark) => mark.day === day)].map((mark) => <button key={`due:${mark.todo.id}`} type="button"
            className={`cal-chip cal-due-chip ${mark.todo.state === "done" ? "done" : ""}`} onClick={() => onTodo(mark.todo)}
            aria-label={t(mark.todo.state === "done" ? "calendar.tasks.dueMarkDone" : "calendar.tasks.dueMark", { title: mark.todo.title, when: mark.todo.due?.at ? timeText(mark.todo.due.at, zone, locale) : t("calendar.allDay") })}>
            <span className="cal-due-word">{t("calendar.tasks.dueWord")}</span>{mark.todo.title}</button>)}
          {todos.filter((todo) => todo.planned && dateOf(toLocal(todo.planned.startAt)) === day).map((todo) => <button key={`todo:${todo.id}`} type="button"
            className={`cal-chip cal-task-chip ${todo.state === "done" ? "done" : ""}`} onClick={() => onTodo(todo)}
            aria-label={t(todo.state === "done" ? "calendar.tasks.blockDone" : "calendar.tasks.block", { title: todo.title, start: timeText(todo.planned!.startAt, zone, locale), end: timeText(todo.planned!.endAt, zone, locale) })}>
            <span className="cal-dot cal-task-dot" aria-hidden/><span className="cal-chip-time">{timeText(todo.planned!.startAt, zone, locale)}</span>{todo.title}</button>)}
        </div>;
      })}
    </div>)}
  </div>;
}
