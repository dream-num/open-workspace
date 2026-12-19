import { directoryEntries, searchPeople } from "@open-workspace/client-core/people/directory";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { appById, type AppPageProps, type ScheduleSurfaceProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { ManagedBooking } from "@open-workspace/calendar-contracts/booking";
import { BookingManagement } from "./BookingManagement";
import { useSession } from "@open-workspace/client-core/account";
import { Popover } from "@open-workspace/client-core/shell";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { spaceIdOfTodoList } from "@open-workspace/core/space-todos";
import { scheduleProjectId } from "@open-workspace/core/projects";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import {
  ArrowLeft, CalendarDays, CircleCheck, Search, Settings, Building, ChartColumn, Check, ChevronDown, ChevronLeft, ChevronRight, Compass,
  EllipsisVertical, House, Menu, Plus, Users, Video, X,
} from "@open-workspace/client-core/ui/icons";
import type { Instant, PlainDate, WeekDay } from "@open-workspace/core/localization";
import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import { addDays, createTimeService, dateOf, localMilliseconds, parsePlainDate } from "@open-workspace/intl/time";
import { calendarApi, type BusyAnswer, type CalendarView, type EventView, type Occurrence, type ResolvedWorkLocation } from "./api";
import { AppointmentSchedules } from "./AppointmentSchedules";
import { CalendarSearchForm, CalendarSearchResults, hasSearchFilters } from "./CalendarSearch";
import { ScheduleView, YearGrid } from "./CalendarViews";
import { EventDetails, NewCalendarDialog, SharingDialog } from "./Dialogs";
import { DiscoverCalendarsDialog } from "./DiscoverCalendarsDialog";
import { EventDialog, type Draft } from "./EventDialog";
import { EventsFromMailDialog } from "./EventsFromMailDialog";
import { ExternalCalendarsDialog } from "./ExternalCalendarsDialog";
import { dateText, datesText, hourText, offsetLabel, timeText } from "./format";
import { calendarEventHref, dateOfCalendarEvent, findMatchingOccurrence, parseCalendarEventRoute } from "./knowledge-navigation";
import {
  daysOf, inAllDayRow, layOut, monthDays, movedTimedRange, normalizedDateRange, normalizedMinuteRange,
  onDate, placeOf, routeOf, snapMinutes, step, type AnchorRect, type Place, type View,
} from "./layout";
import { useEventServices } from "./EventFields";
import { QuickCreatePopover } from "./QuickCreatePopover";
import { useTasksView } from "./Tasks";
import { dueMarks, movedBlock, movedDue, placedBlock, tasksPlace } from "./tasks-layout";
import { TimeInsightsDialog } from "./TimeInsightsDialog";
import { DueMark, TodoBlock, type GridMove } from "./TodoMarks";
import { TodoPanel, type TodoDraft } from "./TodoPanel";
import { MentionNotice } from "@open-workspace/client-core/people/MentionNotice";
import { TodoMentionNotice } from "./TodoMentionNotice";
import { todosApi, type Todo, type TodoList } from "./todos";
import { WorkLocationDialog } from "./WorkLocationDialog";
import "./calendar.css";
import "./booking.css";

/*
 * Calendar, aligned 1:1 with Google Calendar (docs/ui/calendar.md): 64px top bar with drawer toggle, Today,
 * prev/next arrows, period heading, and a Material 3 View switcher menu (Day/Week/Month/Year/Schedule/4 days
 * with keyboard shortcuts and weekend/completed-task toggles); left 256px sidebar with Create dropdown, mini-month,
 * Meet with, Booking pages, Time Insights, and collapsible My calendars & Other calendars; interactive
 * grid supporting drag-to-select multi-time (15-min snap) and multi-day spans, drag-to-move/resize existing events,
 * and floating anchored quick-create & event-detail popovers.
 */

const HOUR = 48;
const DUE_LABEL_MINUTES = 22 * 60 / HOUR;
const columnStyle = ({ column, columns }: { column: number; columns: number }) => ({
  left: `calc(${column} * (100% - 8px) / ${columns})`,
  width: `calc((100% - 8px) / ${columns})`,
});
const time = createTimeService();
const hiddenKey = (owner: string) => `ow.calendar.hidden.${owner}`;
const followedKey = (owner: string) => `ow.calendar.tasks.followed.${owner}`;
const doneKey = (owner: string) => `ow.calendar.tasks.done.${owner}`;
const weekendsKey = (owner: string) => `ow.calendar.weekends.${owner}`;

type Dialog =
  | { kind: "quickNew"; draft: Draft; anchor: AnchorRect; ghost: GhostSelection }
  | { kind: "new"; draft: Draft; fullscreen?: boolean }
  | { kind: "details"; occurrence: Occurrence; anchor?: HTMLButtonElement; highlighted?: boolean }
  | { kind: "edit"; attachMeet?: boolean; event: EventView; occurrence: Occurrence }
  | { kind: "sharing"; calendar: CalendarView }
  | { kind: "newCalendar" }
  | { kind: "discover" }
  | { kind: "workLocation"; date: PlainDate }
  | { kind: "insights" }
  | { kind: "mailEvents" }
  | { kind: "externalCalendars"; reconnect?: string; result?: string; account?: string }
  | { kind: "appointments"; create?: true; date?: PlainDate }
  | { kind: "todo"; todo?: Todo; draft?: TodoDraft };

type GhostSelection =
  | { kind: "timed"; day: PlainDate; startMin: number; endMin: number }
  | { kind: "days"; start: PlainDate; end: PlainDate };

interface Other { id: string; name: string; answer?: BusyAnswer }

const VIEW_ITEMS: readonly { view: View; shortcut: string }[] = [
  { view: "day", shortcut: "D" },
  { view: "week", shortcut: "W" },
  { view: "month", shortcut: "M" },
  { view: "year", shortcut: "Y" },
  { view: "schedule", shortcut: "A" },
  { view: "fourDays", shortcut: "X" },
];

function formatClock(minutes: number, locale: string): string {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, minutes));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  const d = new Date(Date.UTC(2026, 0, 1, h, m, 0));
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: m === 0 ? undefined : "2-digit", timeZone: "UTC" }).format(d);
}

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

export function InlineSchedule(props: ScheduleSurfaceProps) {
  const [view] = useState(() => props.request || window.matchMedia("(max-width: 600px)").matches ? "day" : "week");
  return <CalendarGrid app={appById("calendar")!} route={"/calendar/" + view + "/" + props.date} files={[]} inline={props}/>;
}

function CalendarGrid({ app, route, inline }: AppPageProps & { inline?: ScheduleSurfaceProps }) {
  const embedded = !!inline;
  const [localPlace, setLocalPlace] = useState<Place>();
  const [overlay, setOverlay] = useState(false);
  const request = inline?.request;
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const locale = useLocale();
  const who = useSession();
  const me = who?.principal?.user.id ?? "";
  const preferences = useLocalizationPreferences();
  const zone = preferences?.context.timeZone ?? deviceTimeZone();
  const firstDay = (preferences?.context.firstDayOfWeek ?? 7) as WeekDay;
  const today = time.today(zone);
  const tasks = tasksPlace(route);
  // Task URLs carry no date. Keep the calendar window and its loaded events while the board is open.
  const lastCalendar = useRef<Place>({ view: "week", date: today });
  const place = localPlace ?? (tasks ? lastCalendar.current : placeOf(route, today));
  if (!tasks) lastCalendar.current = place;
  const notifyDate = inline?.onDateChange;
  useEffect(() => { notifyDate?.(place.date); }, [notifyDate, place.date]);
  const gridScroll = useRef(7 * HOUR - HOUR / 2);
  const searchQuery = route.split("?")[1] ?? "";
  const searchParams = new URLSearchParams(searchQuery);
  const finding = !tasks && searchParams.has("search");
  const findButton = useRef<HTMLButtonElement>(null);
  const calendarHref = routeOf(place);
  const closeSearch = useCallback(() => {
    location.hash = calendarHref;
    requestAnimationFrame(() => findButton.current?.focus());
  }, [calendarHref]);

  const calendarAnchor = useMemo(() => parseCalendarEventRoute(route), [route]);
  const invite = useMemo(() => new URLSearchParams(route.split("?")[1] ?? "").get("invite")?.trim() || undefined, [route]);
  const [showWeekends, setShowWeekends] = useState(() => localStorage.getItem(weekendsKey(me)) !== "hidden");
  const [showFollowed, setShowFollowed] = useState(false);
  useEffect(() => { setShowFollowed(Boolean(me) && localStorage.getItem(followedKey(me)) === "shown"); }, [me]);
  const [showDone, setShowDone] = useState(() => localStorage.getItem(doneKey(me)) !== "hidden");
  const days = useMemo(() => daysOf(place, firstDay, showWeekends), [place.view, place.date, firstDay, showWeekends]);
  const from = time.dayBounds(days[0], zone).start, to = time.dayBounds(days[days.length - 1], zone).end;
  const windowKey = `${from}|${to}`;
  const [drawer, setDrawer] = useState(() => window.matchMedia?.("(min-width: 900px)").matches ?? true);
  const [tasksDrawer, setTasksDrawer] = useState(true);
  const [calendars, setCalendars] = useState<CalendarView[]>([]);
  const scope = inline?.scope ?? searchParams.get("projectCalendar") ?? "";
  const projectCalendar = scheduleProjectId(scope) ? calendars.find(entry => entry.id === scope) : undefined;
  const target = inline?.writable !== false && projectCalendar?.access === "write" ? projectCalendar.id : undefined;
  const [calendarsReady, setCalendarsReady] = useState(false);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(hiddenKey(me)) ?? "[]") as string[]));
  const [occurrences, setOccurrences] = useState<Occurrence[]>([]);
  const [occurrencesWindow, setOccurrencesWindow] = useState("");
  const [others, setOthers] = useState<Other[]>([]);
  const [dialog, setDialog] = useState<Dialog>();
  const eventServices = useEventServices(dialog?.kind === "details" || dialog?.kind === "quickNew" || dialog?.kind === "new" || dialog?.kind === "edit");
  useEffect(() => {
    if (!finding || dialog) return;
    const exitSearch = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !composing(event)) closeSearch();
    };
    window.addEventListener("keydown", exitSearch);
    return () => window.removeEventListener("keydown", exitSearch);
  }, [finding, dialog, closeSearch]);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [insightsOpen, setInsightsOpen] = useState(true);
  const [myCalsOpen, setMyCalsOpen] = useState(true);
  const [otherCalsOpen, setOtherCalsOpen] = useState(true);
  const [highlightedOccurrenceId, setHighlightedOccurrenceId] = useState<string>();
  const [anchorProblem, setAnchorProblem] = useState<string>();

  const viewMenuRef = useRef<HTMLDivElement>(null);
  const createMenuRef = useRef<HTMLDivElement>(null);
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
            localStorage.setItem(hiddenKey(me), JSON.stringify([...next]));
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
            { timeZone: zone, passageId: calendarAnchor.passageId, date: targetDate },
          ));
          return;
        }
        // A freshly created or moved event can reach its detail link before the live list for this day refreshes.
        const latest = await calendarApi.events({ from, to, timeZone: zone });
        if (!active) return;
        if (findMatchingOccurrence(latest, { calendarId: targetCalendarId, eventId: targetEventId, occurrence: targetOccurrence })) {
          setOccurrences(latest);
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
  }, [route, calendarAnchor, occurrences, occurrencesWindow, windowKey, from, to, days, zone, me, t]);
  const placeDateRef = useRef(place.date);
  placeDateRef.current = place.date;
  useEffect(() => {
    if (!invite || !calendarsReady) return;
    let active = true;
    const lookup = invite.includes("@")
      ? searchPeople({ query: invite, kinds: ["person", "group"] }).then(page => page.results)
      : directoryEntries([invite]);
    void lookup.catch(() => []).then(entries => {
      if (!active) return;
      const found = entries.find(entry => entry.id === invite || entry.email?.toLowerCase() === invite.toLowerCase());
      const attendee = found ? { id: found.id, name: found.name } : { id: invite, name: invite };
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

  useEffect(() => {
    const [path, search] = route.split("?");
    const params = new URLSearchParams(search);
    const manage = params.get("manage");
    if (calendarsReady && manage) {
      const calendar = calendars.find(entry => entry.id === manage && entry.access === "manage");
      if (calendar) setDialog({ kind: "sharing", calendar });
      else setSnack(t("calendar.anchor.unavailable"));
      params.delete("manage");
      window.history.replaceState(null, "", "#" + path + (params.size ? "?" + params : ""));
      window.dispatchEvent(new Event("hashchange"));
      return;
    }
    const create = params.get("create");
    if (!calendarsReady || (create !== "meeting" && create !== "event")) return;
    setDialog({ kind: "new", draft: { date: placeDateRef.current, addMeeting: create === "meeting" } });
    params.delete("create");
    window.history.replaceState(null, "", "#" + path + (params.size ? "?" + params : ""));
    window.dispatchEvent(new Event("hashchange"));
  }, [route, calendarsReady, calendars, t]);

  useEffect(() => {
    const [path, search] = route.split("?");
    const params = new URLSearchParams(search);
    const reconnect = params.get("reconnect") || undefined;
    const result = params.get("googleAuth") || undefined;
    if (!calendarsReady || (!reconnect && !result)) return;
    setDialog({ kind: "externalCalendars", reconnect, result, account: params.get("account") || undefined });
    window.history.replaceState(null, "", "#" + path);
    window.dispatchEvent(new Event("hashchange"));
  }, [route, calendarsReady]);

  const [snack, setSnack] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [mini, setMini] = useState(place.date);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [todoLists, setTodoLists] = useState<TodoList[]>([]);
  const [todosOff, setTodosOff] = useState<string>();
  const [locationsEnabled, setLocationsEnabled] = useState(false);
  const [myLocations, setMyLocations] = useState<Map<string, ResolvedWorkLocation>>(() => new Map());
  useEffect(() => setMini(place.date), [place.date]);

  const go = useCallback((next: Partial<Place>) => {
    if (embedded) { setLocalPlace({ ...place, ...next }); return; }
    location.hash = routeOf({ ...place, ...next }) + (projectCalendar ? "?projectCalendar=" + encodeURIComponent(projectCalendar.id) : "");
  }, [place.view, place.date, projectCalendar, embedded]);

  // Dismiss Create and View menus on outside click or Escape.
  useEffect(() => {
    if (!creating && !viewMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (creating && !createMenuRef.current?.contains(event.target as Node)) setCreating(false);
      if (viewMenuOpen && !viewMenuRef.current?.contains(event.target as Node)) setViewMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setCreating(false); setViewMenuOpen(false); }
    };
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); window.removeEventListener("keydown", onKey); };
  }, [creating, viewMenuOpen]);

  // Google Calendar single-letter keyboard shortcuts when no input/dialog is focused.
  useEffect(() => {
    if (embedded || tasks || finding) return;
    const onKey = (event: KeyboardEvent) => {
      if (dialog || event.metaKey || event.ctrlKey || event.altKey || composing(event)) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      const key = event.key.toLowerCase();
      if (key === "/") { event.preventDefault(); location.hash = routeOf(place) + "?search="; }
      else if (key === "d") { event.preventDefault(); go({ view: "day" }); }
      else if (key === "w") { event.preventDefault(); go({ view: "week" }); }
      else if (key === "m") { event.preventDefault(); go({ view: "month" }); }
      else if (key === "y") { event.preventDefault(); go({ view: "year" }); }
      else if (key === "a") { event.preventDefault(); go({ view: "schedule" }); }
      else if (key === "x") { event.preventDefault(); go({ view: "fourDays" }); }
      else if (key === "t") { event.preventDefault(); go({ date: today }); }
      else if (key === "j" || key === "n") { event.preventDefault(); go({ date: step(place, 1) }); }
      else if (key === "k" || key === "p") { event.preventDefault(); go({ date: step(place, -1) }); }
      else if (key === "c") { event.preventDefault(); setDialog({ kind: "new", draft: { date: place.date } }); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embedded, tasks, finding, dialog, go, place, today]);

  const isTasksApp = app.id === "tasks";
  const calendarOff = Boolean(who?.servicesOff?.includes("calendar"));
  const tasksBase = isTasksApp ? "#/tasks" : "#/calendar/tasks";
  const loadCalendars = useCallback(() => {
    if (isTasksApp || calendarOff) return;
    void calendarApi.calendars().then(
      (found) => { setCalendars(found); setCalendarsReady(true); },
      (failure: Error) => { setProblem(failure.message); setCalendarsReady(true); },
    );
  }, [isTasksApp, calendarOff]);
  const firstVisibleDay = days[0], lastVisibleDay = days[days.length - 1];
  const loadLocations = useCallback(() => {
    if (embedded || isTasksApp || calendarOff) return;
    void calendarApi.workLocations({ from: firstVisibleDay, to: place.view === "year" ? firstVisibleDay : lastVisibleDay }).then((res) => {
      setLocationsEnabled(res.enabled);
      const mine = res.people.find((p) => p.person === me)?.locations ?? res.people[0]?.locations ?? [];
      setMyLocations(new Map(mine.map((loc) => [loc.date, loc])));
    }, () => { setLocationsEnabled(false); setMyLocations(new Map()); });
  }, [embedded, isTasksApp, calendarOff, firstVisibleDay, lastVisibleDay, me, place.view]);

  const eventsAsked = useRef(0);
  const [calendarRevision, setCalendarRevision] = useState(0);
  const todosAsked = useRef(0);
  const load = useCallback(() => {
    if (isTasksApp || calendarOff || request?.kind === "create") return;
    const asked = ++eventsAsked.current;
    void calendarApi.events({ from, to, timeZone: zone }).then((found) => { if (asked !== eventsAsked.current) return; setOccurrences(found); setCalendarRevision(asked); setOccurrencesWindow(windowKey); setProblem(undefined); },
      (failure: Error) => { if (asked === eventsAsked.current) { setOccurrencesWindow(windowKey); setProblem(failure.message); } });
  }, [isTasksApp, calendarOff, from, to, zone, windowKey, request?.kind]);
  const loadTodos = useCallback(() => {
    if (tasks || request) return;
    const asked = ++todosAsked.current;
    void todosApi.items({ from, to, timeZone: zone }).then((found) => { if (asked !== todosAsked.current) return; setTodos(found); setTodosOff(undefined); },
      (failure: { code?: string; message: string }) => setTodosOff(failure.code === "not_found" || failure.code === "not_enabled" ? t("calendar.tasks.off") : failure.message));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to, zone, tasks !== undefined, request]);

  useEffect(loadCalendars, [loadCalendars]);
  useEffect(load, [load]);
  useEffect(loadLocations, [loadLocations]);
  useEffect(loadTodos, [loadTodos]);
  useEffect(() => {
    if (tasks || request) return;
    void todosApi.lists().then(setTodoLists, () => setTodoLists([]));
  }, [dialog?.kind, tasks !== undefined, request]);

  const freeBusyCalendars = embedded ? [] : calendars.filter((calendar) => calendar.access === "freeBusy" && !unchecked.has(calendar.id));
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

  const loadNow = useRef(load);
  loadNow.current = load;
  const loadTodosNow = useRef(loadTodos);
  loadTodosNow.current = loadTodos;
  const loadLocationsNow = useRef(loadLocations);
  loadLocationsNow.current = loadLocations;
  const soon = useRef<number>(undefined);
  const mirroredCalendars = embedded ? "" : calendars.filter(c => c.id.startsWith("google-") && c.owner.id === me).map(c => c.id).sort().join(",");
  useEffect(() => {
    if (!mirroredCalendars) return;
    let alive = true, running = false;
    async function refresh() {
      if (!alive || running || document.hidden) return;
      running = true;
      try {
        const accounts = await calendarApi.externalAccounts();
        let changed = false;
        for (const account of accounts.filter(a => a.meetingSyncEnabled && a.canWrite)) {
          const result = await calendarApi.syncMeetings(account.id);
          changed ||= result.changed > 0;
        }
        if (alive && changed) loadNow.current();
      } catch (error) { if (alive) setProblem(error instanceof Error ? error.message : String(error)); }
      finally { running = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener("focus", refresh);
    return () => { alive = false; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [mirroredCalendars]);
  useLiveEvents(["calendar.*", "projects.project.*", "authorization.access.changed"], () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; loadNow.current(); loadCalendars(); loadLocationsNow.current(); }, 150);
  });
  const todosSoon = useRef<number>(undefined);
  useLiveEvents(["todos.*", "projects.project.*", "authorization.access.changed"], () => {
    if (todosSoon.current !== undefined) return;
    todosSoon.current = window.setTimeout(() => { todosSoon.current = undefined; loadTodosNow.current(); }, 150);
  }, loadTodos);
  useEffect(() => () => window.clearTimeout(todosSoon.current), []);
  useEffect(() => () => window.clearTimeout(soon.current), []);
  useEffect(() => { if (!snack) return; const timer = window.setTimeout(() => setSnack(undefined), 4000); return () => window.clearTimeout(timer); }, [snack]);

  const toggle = (id: string) => {
    if (projectCalendar) location.hash = calendarHref;
    const next = new Set(unchecked);
    if (next.has(id)) next.delete(id); else next.add(id);
    setUnchecked(next);
    localStorage.setItem(hiddenKey(me), JSON.stringify([...next]));
  };
  const toggleFollowed = () => { const next = !showFollowed; setShowFollowed(next); localStorage.setItem(followedKey(me), next ? "shown" : "hidden"); };
  const toggleDone = () => { const next = !showDone; setShowDone(next); localStorage.setItem(doneKey(me), next ? "shown" : "hidden"); };
  const toggleWeekends = () => { const next = !showWeekends; setShowWeekends(next); localStorage.setItem(weekendsKey(me), next ? "shown" : "hidden"); };

  const hidden = projectCalendar ? new Set(calendars.filter(c => c.id !== projectCalendar.id).map(c => c.id)) : unchecked;
  const primary = overlay ? calendars.find(entry => entry.primary)?.id : undefined;
  const inScope = (entry: Occurrence) => entry.calendar === scope || inline?.calendarIds.has(entry.calendar) || inline?.eventIds.has(entry.event);
  const shown = inline ? occurrences.filter(entry => inScope(entry) || entry.calendar === primary)
    .map(entry => inline.writable && inScope(entry) ? entry : { ...entry, canEdit: false })
    : occurrences.filter(occurrence => projectCalendar ? occurrence.calendar === projectCalendar.id : occurrence.invited || !unchecked.has(occurrence.calendar));
  const busyBlocks = [...others.flatMap((other) => (other.answer?.busy ?? []).map((span, index) => ({ id: `${other.id}/${index}`, who: other.name, ...span }))),
    ...shared.flatMap((answer) => (answer.busy ?? []).map((span, index) => ({ id: `${answer.calendar}/${index}`, who: calendars.find((calendar) => calendar.id === answer.calendar)?.name ?? answer.calendar, ...span })))];
  const toLocal = (at: Instant) => time.toLocal(at, zone);
  const closeDialog = () => {
    setDialog(undefined);
    if (request) inline?.onClose();
  };
  const saved = (message: string, created?: string) => {
    inline?.onChanged(created);
    setDialog(undefined); setSnack(message); load(); loadLocations(); loadTodos(); };
  const shownTodos = todos.filter(todo => {
    if (!showDone && todo.state === "done") return false;
    if (inline) return todo.list === scope || inline.itemIds.has(todo.id);
    if (projectCalendar) return todo.list === projectCalendar.id;
    if (unchecked.has(todo.list)) return false;
    // A space's board is readable by everyone in it. Only my work belongs on my calendar by default.
    if (todo.owner.id === me) return true;
    if (todo.following) return showFollowed;
    if (spaceIdOfTodoList(todo.list)) return false;
    return showFollowed || !todo.related.some(person => person.id === me);
  });
  const failed = (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure));

  const moveEvent = async (occurrence: Occurrence, deltaDays: number, deltaMinutes: number, resizeDeltaMinutes: number) => {
    try {
      const full = await calendarApi.event(occurrence.event);
      const nextTime = movedTimedRange(toLocal(occurrence.start), toLocal(occurrence.end), deltaDays, deltaMinutes, resizeDeltaMinutes, zone);
      await calendarApi.update({
        event: full.id,
        expectedVersion: full.version,
        time: { kind: "zoned", start: nextTime.start, end: nextTime.end, timeZone: nextTime.timeZone },
      });
      setSnack(t("calendar.eventMoved"));
      inline?.onChanged();
      load();
    } catch (failure) {
      failed(failure);
    }
  };

  const todoActions = {
    open: (todo: Todo) => inline?.itemIds.has(todo.id) ? inline.openItem(todo.id) : setDialog({ kind: "todo", todo }),
    complete: (todo: Todo) => void (todo.state === "done" ? todosApi.reopen(todo.id) : todosApi.complete(todo.id))
      .then(() => { setSnack(todo.state === "done" ? t("calendar.tasks.reopened") : t("calendar.tasks.completed")); loadTodos(); inline?.onChanged(); },
        () => setDialog({ kind: "todo", todo })),
    schedule: (todo: Todo, move: GridMove) => {
      const next = movedBlock(time, todo.planned!, zone, move);
      void todosApi.schedule(todo.id, next.start, next.end, next.timeZone).then(() => { setSnack(t("calendar.tasks.rescheduled")); loadTodos(); inline?.onChanged(); }, failed);
    },
    moveDue: (todo: Todo, move: GridMove) => {
      const next = movedDue(time, todo.due!, zone, move);
      void todosApi.update(todo.id, next).then(() => { setSnack(t("calendar.tasks.dueMoved")); loadTodos(); inline?.onChanged(); }, failed);
    },
  };
  const mine = calendars.filter((calendar) => calendar.owner.id === me);
  const canSchedule = mine.length > 0 && who?.principal?.workspace?.role !== "guest";
  const theirs = calendars.filter((calendar) => calendar.owner.id !== me);

  const title = place.view === "month" ? dateText(place.date, locale, { month: "long", year: "numeric" })
    : place.view === "year" ? String(parsePlainDate(place.date).year)
    : place.view === "day" ? dateText(place.date, locale, { month: "long", day: "numeric", year: "numeric" })
    : datesText(days[0], days[days.length - 1], locale, { month: "long", year: "numeric" });

  const viewNames: Record<View, string> = {
    day: t("calendar.view.day"),
    week: t("calendar.view.week"),
    month: t("calendar.view.month"),
    year: t("calendar.view.year"),
    schedule: t("calendar.view.schedule"),
    fourDays: t("calendar.view.fourDays"),
  };

  const switcher = <div key="switch" role="group" className="cal-app-switch" aria-label={t("calendar.find.switch")}>
    {calendarOff ? <button disabled aria-label={t("calendar.find.calendar")}><CalendarDays size={20}/></button>
      : <a href={calendarHref} aria-current={!tasks ? "page" : undefined} aria-label={t("calendar.find.calendar")} title={t("calendar.find.calendar")}
        onClick={event => event.currentTarget.focus({ preventScroll: true })}><CalendarDays size={20}/></a>}
    {todosOff ? <button disabled title={todosOff} aria-label={t("calendar.tasks.title")}><CircleCheck size={20}/></button>
      : <a href={tasksBase} aria-current={tasks ? "page" : undefined} aria-label={t("calendar.tasks.title")} title={t("calendar.tasks.title")}
        onClick={event => event.currentTarget.focus({ preventScroll: true })}><CircleCheck size={20}/></a>}
  </div>;
  const drawerOpen = tasks ? tasksDrawer : drawer;
  const toggleDrawer = () => {
    if (tasks) setTasksDrawer(!tasksDrawer);
    else setDrawer(!drawer);
  };
  const drawerButton = <button type="button" className="cal-round cal-drawer-button" aria-label={t("calendar.mainMenu")} title={t("calendar.mainMenu")} aria-expanded={drawerOpen} onClick={toggleDrawer}><Menu size={24}/></button>;
  const navigation = tasks ? <div className="cal-nav">
    <h1 className="cal-period">{t("calendar.tasks.title")}</h1>{switcher}
  </div> : finding ? <CalendarSearchForm key={searchQuery} query={searchQuery} calendars={calendars}
    submit={params => { location.hash = routeOf(place) + "?" + params; }} close={closeSearch}/> : <div className="cal-nav">
    <button type="button" className="cal-today" onClick={() => go({ date: today })}>{t("calendar.today")}</button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.previous.${place.view}`)} title={t(`calendar.previous.${place.view}`)} onClick={() => go({ date: step(place, -1) })}><ChevronLeft size={20}/></button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.next.${place.view}`)} title={t(`calendar.next.${place.view}`)} onClick={() => go({ date: step(place, 1) })}><ChevronRight size={20}/></button>
    <h1 className="cal-period">{title}</h1>
    {!inline && <>{projectCalendar && <button className="cal-project-filter" type="button" onClick={() => { location.hash = calendarHref; }}
      title={t("calendar.project.all")}><bdi>{projectCalendar.name}</bdi><X size={16}/></button>}
    <button ref={findButton} type="button" className="cal-round cal-search-button" aria-label={t("workspace.search")} title={t("workspace.search")} onClick={() => { location.hash = routeOf(place) + "?search="; }}><Search size={24}/></button>
    <Popover label={t("workspace.settings")} icon={<Settings size={24}/>} className="cal-settings-menu">
      {locationsEnabled && <button type="button" onClick={() => setDialog({ kind: "workLocation", date: place.date })}>{t("calendar.workloc.title")}</button>}
      <button type="button" onClick={() => setDialog({ kind: "mailEvents" })}>{t("calendar.mail.title")}</button>
      <button type="button" onClick={() => setDialog({ kind: "externalCalendars" })}>{t("calendar.coex.title")}</button>
    </Popover></>}
    {inline && <label className="cal-overlay-toggle" title={t("calendar.project.personalHint")}>
      <Checkbox checked={overlay} onChange={() => setOverlay(!overlay)}/>{t("calendar.project.personal")}
    </label>}
    <div className="cal-view-wrap" ref={viewMenuRef}>
      <button type="button" className="cal-view-btn" aria-label={`${t("calendar.view")}: ${viewNames[place.view]}`} aria-haspopup="menu" aria-expanded={viewMenuOpen}
        onClick={() => setViewMenuOpen(!viewMenuOpen)}>
        <span>{viewNames[place.view]}</span>
        <ChevronDown size={18} aria-hidden/>
      </button>
      {viewMenuOpen && <div className="cal-view-menu" role="menu" aria-label={t("calendar.view")}>
        {VIEW_ITEMS.map(({ view, shortcut }) => (
          <button key={view} type="button" role="menuitem" aria-current={place.view === view ? "true" : undefined}
            className={place.view === view ? "active" : ""}
            onClick={() => { setViewMenuOpen(false); go({ view }); }}>
            <span>{viewNames[view]}</span>
            <kbd>{shortcut}</kbd>
          </button>
        ))}
        <div className="cal-menu-sep" role="separator"/>
        <button type="button" role="menuitemcheckbox" aria-checked={showWeekends} onClick={toggleWeekends}>
          <span className="cal-menu-check">{showWeekends && <Check size={16} aria-hidden/>}</span>
          <span>{t("calendar.showWeekends")}</span>
        </button>
        {!todosOff && <button type="button" role="menuitemcheckbox" aria-checked={showDone} onClick={toggleDone}>
          <span className="cal-menu-check">{showDone && <Check size={16} aria-hidden/>}</span>
          <span>{t("calendar.tasks.showCompleted")}</span>
        </button>}
        {!todosOff && !inline && !projectCalendar && <button type="button" role="menuitemcheckbox" aria-checked={showFollowed} onClick={toggleFollowed}>
          <span className="cal-menu-check">{showFollowed && <Check size={16} aria-hidden/>}</span>
          <span>{t("calendar.tasks.showFollowed")}</span>
        </button>}
      </div>}
    </div>
    {inline ? <a className="cal-text-button" href={routeOf(place) + "?projectCalendar=" + encodeURIComponent(scope)}>{t("calendar.project.open")}</a> : switcher}
  </div>;

  const miniDays = monthDays(mini, firstDay);
  const miniMonth = parsePlainDate(mini).month;
  const weekDays = daysOf({ view: "week", date: today }, firstDay);
  const activeDaySet = useMemo(() => new Set(place.view === "year" || place.view === "schedule" ? [place.date] : days), [place.view, place.date, days]);
  const taskView = useTasksView({
    active: Boolean(tasks), ...tasks, me, zone,
    onOpenItem: (id) => {
      // The employee may already have left the task while a confirmation was saving.
      if (location.hash.slice(1) === route) location.hash = id ? `${tasksBase}/item/${encodeURIComponent(id)}` : tasksBase;
    },
  });

  const activeGhost = dialog?.kind === "quickNew" ? dialog.ghost : undefined;

  const createMenuItems = (
    <>
      <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "new", draft: { date: place.date } }); }}>{t("calendar.createEvent")}</button>
      <button type="button" role="menuitem" disabled={Boolean(todosOff)} title={todosOff} onClick={() => { setCreating(false); setDialog({ kind: "todo", draft: { date: place.date } }); }}>{t("calendar.createTask")}</button>
      <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "new", draft: { date: place.date, eventKind: "outOfOffice" } }); }}>{t("calendar.eventKind.outOfOffice")}</button>
      <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "new", draft: { date: place.date, eventKind: "focusTime" } }); }}>{t("calendar.eventKind.focusTime")}</button>
      {locationsEnabled && <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "workLocation", date: place.date }); }}>{t("calendar.workloc.title")}</button>}
      {canSchedule && <button type="button" role="menuitem" onClick={() => { setCreating(false); setDialog({ kind: "appointments", create: true }); }}>{t("calendar.schedule.new")}</button>}
    </>
  );
  const createMenu = creating ? (
    <div className="cal-create-menu" role="menu" aria-label={t("calendar.create")}>
      {createMenuItems}
    </div>
  ) : null;

  const opened = useRef(false);
  useEffect(() => {
    if (!request || opened.current || !calendarsReady) return;
    if (request.kind === "create") {
      if (!target) return;
      const now = time.toLocal(time.now(), zone);
      const minutes = (Number(now.slice(11, 13)) + 1) * 60;
      const next = place.date <= today && minutes >= 23 * 60;
      opened.current = true;
      setDialog({ kind: "new", draft: {
        date: next ? addDays(today, 1) : place.date, minutes: next || place.date > today ? 540 : minutes,
        title: request.title, addMeeting: request.meeting || undefined, calendar: target,
      } });
    } else if (occurrencesWindow === windowKey) {
      const occurrence = findMatchingOccurrence(shown, { eventId: request.event, occurrence: request.occurrence });
      opened.current = true;
      if (occurrence) setDialog({ kind: "details", occurrence });
      else setAnchorProblem(t("calendar.anchor.unavailable"));
    }
  }, [request, calendarsReady, target, zone, today, place.date, occurrencesWindow, windowKey, shown, t]);

  const destinations = inline ? calendars.filter(entry => entry.id === scope) : calendars;
  const dialogs = taskView ? <TodoMentionNotice onChanged={loadTodos}/> : <>
        {snack && <div className="cal-snackbar" role="status">{snack}<button type="button" className="cal-round tiny" aria-label={t("calendar.close")} onClick={() => setSnack(undefined)}><X size={16}/></button></div>}
        {dialog?.kind === "quickNew" && <QuickCreatePopover services={eventServices} people={inline?.people}
          key={JSON.stringify([dialog.draft.date, dialog.draft.endDate, dialog.draft.minutes, dialog.draft.endMinutes, dialog.draft.allDay])}
          draft={target ? { calendar: target, ...dialog.draft } : dialog.draft} anchor={dialog.anchor} calendars={destinations} todoLists={inline ? todoLists.filter(list => list.id === scope) : todoLists} todosOff={todosOff} zone={zone}
          onClose={closeDialog} onSaved={saved}
          onWorkLocation={!locationsEnabled || place.view === "month" ? undefined : date => setDialog({ kind: "workLocation", date })}
          onAppointmentSchedule={!inline && place.view !== "month" && canSchedule ? date => setDialog({ kind: "appointments", create: true, date }) : undefined}
          onUndock={next => setDialog({ ...dialog, ghost: place.view === "month" || next.allDay
            ? { kind: "days", start: next.date, end: next.endDate ?? next.date }
            : { kind: "timed", day: next.date, startMin: next.minutes ?? 0, endMin: next.endDate && next.endDate > next.date ? 1440 : next.endMinutes ?? 0 } })}
          onMoreOptions={(fullDraft) => setDialog({ kind: "new", draft: fullDraft, fullscreen: true })}/>}
        {dialog?.kind === "new" && <EventDialog services={eventServices} people={inline?.people} key={JSON.stringify([dialog.draft.date, dialog.draft.endDate, dialog.draft.minutes, dialog.draft.endMinutes, dialog.draft.allDay, dialog.draft.attendees])}
          me={me} fullscreen={dialog.fullscreen} draft={target ? { calendar: target, ...dialog.draft } : dialog.draft} calendars={destinations} zone={zone} onClose={closeDialog} onSaved={saved}/>}
        {dialog?.kind === "edit" && <EventDialog services={eventServices} people={inline?.people} me={me} attachMeet={dialog.attachMeet} event={dialog.event} occurrence={dialog.occurrence} calendars={calendars} zone={zone} onClose={closeDialog} onSaved={saved}/>}
        {dialog?.kind === "details" && <EventDetails occurrence={dialog.occurrence} anchor={dialog.anchor} highlighted={dialog.highlighted} calendars={calendars} zone={zone} onClose={closeDialog}
          canAddMeet={eventServices.canAddMeet}
          featured={inline?.featured.has(dialog.occurrence.event)}
          toggleFeatured={inline?.eventIds.has(dialog.occurrence.event) ? inline.toggleFeatured : undefined}
          onEdit={(event, attachMeet) => setDialog({ kind: "edit", event, occurrence: dialog.occurrence, attachMeet })} onDeleted={saved}/>}
        {dialog?.kind === "sharing" && <SharingDialog calendar={dialog.calendar} onClose={closeDialog} onChanged={loadCalendars}/>}
        {dialog?.kind === "appointments" && canSchedule && <AppointmentSchedules date={dialog.date ?? place.date} firstDay={firstDay} calendars={mine} zone={zone} create={dialog.create} onClose={closeDialog}/>}
        {dialog?.kind === "newCalendar" && <NewCalendarDialog onClose={closeDialog} onMade={() => { setDialog(undefined); loadCalendars(); }}/>}
        {dialog?.kind === "discover" && <DiscoverCalendarsDialog onClose={closeDialog} onChanged={() => { loadCalendars(); load(); }}/>}
        {dialog?.kind === "workLocation" && <WorkLocationDialog date={dialog.date} onClose={closeDialog} onSaved={saved}/>}
        {dialog?.kind === "insights" && <TimeInsightsDialog from={from} to={to} zone={zone} onClose={closeDialog}/>}
        {dialog?.kind === "mailEvents" && <EventsFromMailDialog zone={zone} onClose={closeDialog} onSynced={(msg) => { setSnack(msg); load(); }}/>}
        {dialog?.kind === "externalCalendars" && <ExternalCalendarsDialog zone={zone} reconnect={dialog.reconnect} result={dialog.result} accountId={dialog.account} onClose={closeDialog} onChanged={(msg) => { setSnack(msg); load(); }}/>}
        {dialog?.kind === "todo" && <TodoPanel key={dialog.todo?.id ?? "new"} todo={dialog.todo} draft={dialog.draft} lists={todoLists} zone={zone} me={me}
          onClose={closeDialog} onChanged={(message, keepOpen) => { if (keepOpen) { setSnack(message); loadTodos(); } else saved(message); }}/>}
        {!inline && <><MentionNotice app="calendar"/><TodoMentionNotice onChanged={loadTodos}/></>}
      </>;
  const panel = taskView ? taskView.content : <div className="cal-panel" role={embedded ? "region" : "main"} aria-label={title}>
        {problem && <p className="cal-problem" role="alert">{problem}</p>}
        {anchorProblem && <p className="cal-problem" role="alert" data-anchor-status="unavailable">{anchorProblem}</p>}
        {finding && hasSearchFilters(searchParams) ? <CalendarSearchResults key={searchQuery} revision={calendarRevision} query={searchQuery} date={place.date} zone={zone} locale={locale} unchecked={unchecked}
          onOpen={(occurrence, anchor) => setDialog({ kind: "details", occurrence, anchor })}/> : place.view === "year" ? (
          <YearGrid date={place.date} today={today} firstDay={firstDay} occurrences={shown} toLocal={toLocal} locale={locale}
            onDay={(day) => go({ view: "day", date: day })}/>
        ) : place.view === "schedule" ? (
          <ScheduleView days={days} today={today} occurrences={shown} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })}
            onOpen={(occurrence, anchor) => setDialog({ kind: "details", occurrence, anchor })}/>
        ) : place.view === "month" ? (
          <MonthGrid days={days} month={parsePlainDate(place.date).month} today={today} showWeekends={showWeekends}
            occurrences={shown} highlightedOccurrenceId={highlightedOccurrenceId} todos={shownTodos} locations={myLocations} activeGhost={activeGhost}
            onWorkLocation={(day) => setDialog({ kind: "workLocation", date: day })} onTodo={todoActions.open}
            toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })}
            onOpen={(occurrence, anchor) => setDialog({ kind: "details", occurrence, anchor })}
            onSelectRange={(start, end, anchor) => (!inline || target) && setDialog({
              kind: "quickNew",
              draft: { date: start, endDate: end, allDay: true, anchor },
              anchor,
              ghost: { kind: "days", start, end },
            })}/>
        ) : (
          <TimeGrid scrollPosition={gridScroll} days={days} today={today} occurrences={shown} highlightedOccurrenceId={highlightedOccurrenceId} todos={shownTodos} locations={myLocations} activeGhost={activeGhost}
            onWorkLocation={(day) => setDialog({ kind: "workLocation", date: day })} todoActions={todoActions}
            busy={busyBlocks} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })}
            onOpen={(occurrence, anchor) => setDialog({ kind: "details", occurrence, anchor })}
            onMoveEvent={(occ, dDays, dMin, dResize) => void moveEvent(occ, dDays, dMin, dResize)}
            onSelectTime={(day, startMin, endMin, anchor) => (!inline || target) && setDialog({
              kind: "quickNew",
              draft: { date: day, endDate: day, minutes: startMin, endMinutes: endMin, allDay: false, anchor },
              anchor,
              ghost: { kind: "timed", day, startMin, endMin },
            })}
            onSelectDays={(start, end, anchor) => (!inline || target) && setDialog({
              kind: "quickNew",
              draft: { date: start, endDate: end, allDay: true, anchor },
              anchor,
              ghost: { kind: "days", start, end },
            })}/>
        )}
      </div>;
  if (inline) {
    const issue = problem || anchorProblem || (calendarsReady && (!projectCalendar || request?.kind === "create" && !target)
      ? t("calendar.anchor.unavailable") : "");
    if (issue) return <div className="cal-problem" role="alert">{issue}
      {request && <button type="button" className="cal-text-button" onClick={inline.onClose}>{t("calendar.close")}</button>}
    </div>;
    if (request) return <>{dialogs}</>;
    return <div className="cal-page cal-embedded">
      {navigation}
      {panel}
      {dialogs}
    </div>;
  }

  return <div style={{ display: "contents" }} onKeyDownCapture={key => {
    // Escape in the select popup dismisses its options before the surrounding dialog.
    if (key.key === "Escape" && key.target instanceof HTMLOptionElement) key.stopPropagation();
  }}>
    <PageSurface
      mode="workspace"
      app={app}
      title={taskView ? t("calendar.tasks.title") : undefined}
      className={`cal-page ${finding ? "cal-finding" : ""} ${drawer && !taskView ? "with-drawer" : ""}`}
      barLeading={finding ? <><button type="button" className="cal-round" aria-label={t("calendar.backToCalendar")} onClick={closeSearch}><ArrowLeft size={24}/></button><h1>{t("workspace.search")}</h1></> : drawerButton}
      barNavigation={navigation}
      chrome={{ bodyClassName: taskView ? "cal-body cal-tasks" : "cal-body" }}
      sidebarAction={taskView ? taskView.sidebarAction : drawer && headerAction ? (
        <Popover label={t("calendar.create")} align="start" icon={<Plus size={18}/>}>
          {createMenuItems}
        </Popover>
      ) : undefined}
      sidebar={taskView ? tasksDrawer && taskView.sidebar : drawer ? <aside key="calendar" className="cal-side" aria-label={t("calendar.sidePanel")}>
        {!headerAction && <div className="cal-create-place" ref={createMenuRef}>
          <button type="button" className="cal-create" aria-haspopup="menu" aria-expanded={creating} onClick={() => setCreating(!creating)}>
            <Plus size={24}/>
            <span>{t("calendar.create")}</span>
            <ChevronDown size={16} className="cal-create-caret" aria-hidden/>
          </button>
          {createMenu}
        </div>}
        <section className="cal-mini" aria-label={t("calendar.smallMonth")}>
          <div className="cal-mini-head">
            <span>{dateText(mini, locale, { month: "long", year: "numeric" })}</span>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.previous.month")} onClick={() => setMini(step({ view: "month", date: mini }, -1))}><ChevronLeft size={16}/></button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.next.month")} onClick={() => setMini(step({ view: "month", date: mini }, 1))}><ChevronRight size={16}/></button>
          </div>
          <div className="cal-mini-grid" role="grid">
            <div role="row" className="cal-mini-row">{weekDays.map((day) => <span role="columnheader" key={day}>{dateText(day, locale, { weekday: "narrow" })}</span>)}</div>
            {Array.from({ length: miniDays.length / 7 }, (_, week) => <div role="row" key={week} className="cal-mini-row">
              {miniDays.slice(week * 7, week * 7 + 7).map((day) => <button key={day} role="gridcell" type="button"
                className={`${day === today ? "today" : ""} ${day === place.date ? "chosen" : activeDaySet.has(day) && (place.view === "week" || place.view === "fourDays") ? "in-range" : ""} ${parsePlainDate(day).month !== miniMonth ? "outside" : ""}`}
                aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" })} aria-current={day === today ? "date" : undefined}
                onClick={() => go({ date: day })}>{parsePlainDate(day).day}</button>)}
            </div>)}
          </div>
        </section>
        <div className="cal-people">
          <div className="cal-people-heading">{t("calendar.meetWith")}</div>
          <div className="cal-people-box">
            <Users size={18} aria-hidden/>
            <PeoplePicker label={t("calendar.searchPeople")} placeholder={t("calendar.searchPeople")} kinds={["person"]} searchOnFocus={false}
              exclude={[me, ...others.map(other => other.id)]}
              onPick={({ id, name }) => setOthers(current => current.some(person => person.id === id) ? current : [...current, { id, name }])}/>
          </div>
          {others.length > 0 && <ul aria-label={t("calendar.peopleShown")}>{others.map((other) => {
            const loc = other.answer?.workingLocations?.find((entry) => entry.date === place.date) ?? other.answer?.workingLocations?.[0];
            const locLabel = loc ? (loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`)) : undefined;
            return <li key={other.id}>
              <span>{other.name}{locLabel ? ` · ${locLabel}` : ""}</span>{other.answer?.error && <span className="cal-muted"> · {t("calendar.notShared")}</span>}
              <button type="button" className="cal-round tiny" aria-label={t("calendar.hidePerson", { name: other.name })} onClick={() => setOthers(others.filter((entry) => entry.id !== other.id))}><X size={16}/></button>
            </li>;
          })}</ul>}
        </div>
        {canSchedule && <section className="cal-list" aria-label={t("calendar.schedule.pages")}>
          <h2>
            <button type="button" className="cal-list-collapse" onClick={() => setDialog({ kind: "appointments" })}>
              <span>{t("calendar.schedule.pages")}</span>
            </button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.schedule.create")} onClick={() => setDialog({ kind: "appointments", create: true })}><Plus size={16}/></button>
          </h2>
        </section>}
        <section className="cal-list cal-insights-side" aria-label={t("calendar.insights.title")}>
          <h2>
            <button type="button" className="cal-list-collapse" aria-expanded={insightsOpen} onClick={() => setInsightsOpen(!insightsOpen)}>
              <span>{t("calendar.insights.title")}</span>
              {insightsOpen ? <ChevronDown size={16} aria-hidden/> : <ChevronRight size={16} aria-hidden/>}
            </button>
          </h2>
          {insightsOpen && <div className="cal-insights-side-body">
            <span className="cal-insights-range">{datesText(days[0], days[days.length - 1], locale, { month: "short", day: "numeric" })}</span>
            <button type="button" className="cal-text-button small cal-insights-link" onClick={() => setDialog({ kind: "insights" })}>
              <ChartColumn size={16} aria-hidden/> {t("calendar.moreInsights")}
            </button>
          </div>}
        </section>
        <CalendarList heading={t("calendar.myCalendars")} open={myCalsOpen} onToggleOpen={() => setMyCalsOpen(!myCalsOpen)} calendars={mine} unchecked={hidden} onToggle={toggle}
          onSettings={(calendar) => setDialog({ kind: "sharing", calendar })}/>
        <CalendarList heading={t("calendar.otherCalendars")} open={otherCalsOpen} onToggleOpen={() => setOtherCalsOpen(!otherCalsOpen)} calendars={theirs} unchecked={hidden} onToggle={toggle}
          onSettings={calendar => setDialog({ kind: "sharing", calendar })}
          action={<span className="cal-list-actions">
            <button type="button" className="cal-round tiny" aria-label={t("calendar.team.browseTitle")} title={t("calendar.team.browseTitle")} onClick={() => setDialog({ kind: "discover" })}><Compass size={16}/></button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.createCalendar")} title={t("calendar.createCalendar")} onClick={() => setDialog({ kind: "newCalendar" })}><Plus size={16}/></button>
          </span>}/>
      </aside> : undefined}
      overlays={dialogs}
    >
      {panel}
    </PageSurface>
  </div>;
}

function CalendarList({ heading, open, onToggleOpen, calendars, unchecked, onToggle, onSettings, action }: {
  heading: string; open: boolean; onToggleOpen: () => void; calendars: CalendarView[]; unchecked: Set<string>;
  onToggle: (id: string) => void; onSettings?: (calendar: CalendarView) => void; action?: ReactNode;
}) {
  const t = useT();
  return <section className="cal-list" aria-label={heading}>
    <h2>
      <button type="button" className="cal-list-collapse" aria-expanded={open} onClick={onToggleOpen}>
        <span>{heading}</span>
        {open ? <ChevronDown size={16} aria-hidden/> : <ChevronRight size={16} aria-hidden/>}
      </button>
      {action}
    </h2>
    {open && <ul>{calendars.map((calendar) => <li key={calendar.id} style={{ "--calendar": calendar.color } as CSSProperties}>
      <label><Checkbox checked={!unchecked.has(calendar.id)} onChange={() => onToggle(calendar.id)}/>
        <span>{calendar.name}</span>{calendar.access === "freeBusy" && <span className="cal-muted"> · {t("calendar.level.freeBusy")}</span>}</label>
      {onSettings && calendar.access === "manage" && <button type="button" className="cal-round tiny cal-cal-opts" aria-label={t("calendar.settingsFor", { name: calendar.name })}
        title={t("calendar.settingsFor", { name: calendar.name })} onClick={() => onSettings(calendar)}><EllipsisVertical size={18}/></button>}
    </li>)}</ul>}
  </section>;
}

function useLabel() {
  const t = useT();
  return (occurrence: Occurrence) => occurrence.hidden ? t("calendar.busy") : occurrence.title || t("calendar.noTitle");
}

interface TodoActions { open: (todo: Todo) => void; complete: (todo: Todo) => void; schedule: (todo: Todo, move: GridMove) => void; moveDue: (todo: Todo, move: GridMove) => void }

function TimeGrid({ scrollPosition, days, today, occurrences, highlightedOccurrenceId, todos, locations, activeGhost, onWorkLocation, todoActions, busy, toLocal, zone, locale, onDay, onOpen, onMoveEvent, onSelectTime, onSelectDays }: {
  scrollPosition: RefObject<number>;
  days: PlainDate[]; today: PlainDate; occurrences: Occurrence[]; highlightedOccurrenceId?: string; todos: Todo[]; locations: Map<string, ResolvedWorkLocation>;
  activeGhost?: GhostSelection;
  onWorkLocation: (day: PlainDate) => void;
  todoActions: TodoActions; busy: { id: string; who: string; start: Instant; end: Instant }[];
  toLocal: (at: Instant) => string; zone: string; locale: string;
  onDay: (day: PlainDate) => void;
  onOpen: (occurrence: Occurrence, anchor: HTMLButtonElement) => void;
  onMoveEvent: (occurrence: Occurrence, deltaDays: number, deltaMinutes: number, resizeDeltaMinutes: number) => void;
  onSelectTime: (day: PlainDate, startMin: number, endMin: number, anchor: AnchorRect) => void;
  onSelectDays: (start: PlainDate, end: PlainDate, anchor: AnchorRect) => void;
}) {
  const t = useT();
  const label = useLabel();
  const hasLocation = days.some((d) => locations.has(d));
  const locText = (loc: ResolvedWorkLocation) => loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`);
  const marks = dueMarks(todos.filter((todo) => todo.state !== "pending"), days, toLocal);
  const dueLabels = marks.times.map(mark => {
    const top = Math.max(0, Math.min(mark.minutes - DUE_LABEL_MINUTES / 2, 24 * 60 - DUE_LABEL_MINUTES));
    return { ...mark, top, bottom: top + DUE_LABEL_MINUTES };
  });
  const { bars, blocks, labels } = layOut([...occurrences, ...todos.filter((todo) => todo.planned).map(placedBlock)], days, toLocal, dueLabels);
  const columns = useRef<HTMLDivElement>(null);
  const columnWidth = () => (columns.current?.getBoundingClientRect().width ?? 700) / days.length;
  const dueRows = new Map<number, number>();
  const dueRow = (column: number) => { const row = dueRows.get(column) ?? 0; dueRows.set(column, row + 1); return row; };
  const dateMarks = marks.dates.map((mark) => ({ ...mark, row: dueRow(mark.column) }));
  const busyLayout = layOut(busy.map((span) => ({ ...span, time: { kind: "instant" as const, start: span.start, end: span.end } })), days, toLocal);
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 60_000); return () => window.clearInterval(timer); }, []);
  useLayoutEffect(() => {
    const grid = scroller.current;
    if (!grid) return;
    grid.scrollTop = scrollPosition.current;
    return () => { scrollPosition.current = grid.scrollTop; };
  }, [scrollPosition]);

  // Drag-to-select multi-time state
  const [timeDrag, setTimeDrag] = useState<{ day: PlainDate; anchorMin: number; currentMin: number; moved: boolean }>();
  // Drag-to-select multi-day state (all-day row)
  const [allDayDrag, setAllDayDrag] = useState<{ anchorIndex: number; currentIndex: number }>();
  // Existing event drag-to-move / resize state
  const [eventDrag, setEventDrag] = useState<{ id: string; mode: "move" | "resize"; dx: number; dy: number; active: boolean }>();
  const eventDragSkipClick = useRef(false);

  const nowLocal = toLocal(new Date(now).toISOString());
  const nowMinutes = (localMilliseconds(nowLocal) - localMilliseconds(`${dateOf(nowLocal)}T00:00:00`)) / 60_000;
  const lanes = Math.max(0, ...bars.map((bar) => bar.lane + 1));
  const rows = lanes + Math.max(0, ...[...dueRows.values()]);

  // In Day view the selection spans the grid. Place the form beside the pointer.
  const selectionAnchor = (rect: AnchorRect, x: number) => days.length === 1 ? { ...rect, left: x, right: x, width: 0 } : rect;

  const startTimeDrag = (day: PlainDate) => (down: ReactPointerEvent<HTMLDivElement>) => {
    // The outside press dismisses quick create. Its release must not start another draft.
    if (activeGhost || down.button !== 0 || down.target !== down.currentTarget) return;
    const colEl = down.currentTarget;
    const rect = colEl.getBoundingClientRect();
    const startY = down.clientY - rect.top;
    const anchorMin = snapMinutes(startY, HOUR, 15);
    const initialClientY = down.clientY;
    let moved = false;
    let currentMin = anchorMin;
    setTimeDrag({ day, anchorMin, currentMin: Math.min(24 * 60, anchorMin + 60), moved: false });

    const onMove = (ev: PointerEvent) => {
      if (Math.abs(ev.clientY - initialClientY) >= 6) moved = true;
      const liveRect = colEl.getBoundingClientRect();
      const y = ev.clientY - liveRect.top;
      currentMin = snapMinutes(y, HOUR, 15);
      setTimeDrag({ day, anchorMin, currentMin: moved ? currentMin : Math.min(24 * 60, anchorMin + 60), moved });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setTimeDrag(undefined);
      const liveRect = colEl.getBoundingClientRect();
      const range = moved
        ? normalizedMinuteRange(anchorMin, currentMin, 15)
        : { start: Math.min(Math.floor(anchorMin / 30) * 30, 23 * 60), end: Math.min(Math.floor(anchorMin / 30) * 30 + 60, 24 * 60) };
      const topPx = liveRect.top + (range.start * HOUR) / 60;
      const heightPx = ((range.end - range.start) * HOUR) / 60;
      onSelectTime(day, range.start, range.end, selectionAnchor({
        left: liveRect.left, top: topPx, right: liveRect.right, bottom: topPx + heightPx, width: liveRect.width, height: heightPx,
      }, down.clientX));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const startAllDayDrag = (index: number) => (down: ReactPointerEvent<HTMLDivElement>) => {
    if (activeGhost || down.button !== 0 || down.target !== down.currentTarget) return;
    const container = down.currentTarget.parentElement;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    let currentIndex = index;
    setAllDayDrag({ anchorIndex: index, currentIndex: index });

    const onMove = (ev: PointerEvent) => {
      const rel = Math.max(0, Math.min(days.length - 1, Math.floor(((ev.clientX - rect.left) / rect.width) * days.length)));
      currentIndex = rel;
      setAllDayDrag({ anchorIndex: index, currentIndex: rel });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setAllDayDrag(undefined);
      const { start, end } = normalizedDateRange(days[index], days[currentIndex]);
      const low = Math.min(index, currentIndex);
      const high = Math.max(index, currentIndex);
      const cellW = rect.width / days.length;
      onSelectDays(start, end, selectionAnchor({
        left: rect.left + low * cellW, top: rect.top, right: rect.left + (high + 1) * cellW, bottom: rect.bottom,
        width: (high - low + 1) * cellW, height: rect.height,
      }, down.clientX));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const startEventPointer = (occurrence: Occurrence, mode: "move" | "resize") => (down: ReactPointerEvent<HTMLElement>) => {
    if (down.button !== 0 || !occurrence.canEdit || occurrence.recurring) return;
    down.stopPropagation();
    const startX = down.clientX, startY = down.clientY;
    const colW = columnWidth();
    let active = false, dx = 0, dy = 0;

    const onMove = (ev: PointerEvent) => {
      dx = ev.clientX - startX;
      dy = ev.clientY - startY;
      if (!active && Math.hypot(dx, dy) >= 5) active = true;
      if (active) setEventDrag({ id: occurrence.id, mode, dx: mode === "move" ? dx : 0, dy, active: true });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setEventDrag(undefined);
      if (!active) return;
      eventDragSkipClick.current = true;
      window.setTimeout(() => { eventDragSkipClick.current = false; }, 50);
      const snappedMin = Math.round(((dy / HOUR) * 60) / 15) * 15;
      const deltaDays = mode === "move" ? Math.round(dx / colW) : 0;
      if (deltaDays === 0 && snappedMin === 0) return;
      if (mode === "move") onMoveEvent(occurrence, deltaDays, snappedMin, 0);
      else onMoveEvent(occurrence, 0, 0, snappedMin);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  // Compute displayed ghost selection (either currently dragging or held open by QuickCreatePopover)
  const shownTimedGhost = timeDrag
    ? { day: timeDrag.day, ...normalizedMinuteRange(timeDrag.anchorMin, timeDrag.currentMin, 15) }
    : activeGhost?.kind === "timed"
      ? { day: activeGhost.day, start: activeGhost.startMin, end: activeGhost.endMin }
      : undefined;

  const shownAllDayGhost = allDayDrag
    ? { first: Math.min(allDayDrag.anchorIndex, allDayDrag.currentIndex), span: Math.abs(allDayDrag.currentIndex - allDayDrag.anchorIndex) + 1 }
    : activeGhost?.kind === "days"
      ? (() => {
        const firstIdx = days.findIndex((d) => d >= activeGhost.start);
        const lastIdx = days.reduce((acc, d, i) => (d <= activeGhost.end ? i : acc), -1);
        return firstIdx >= 0 && lastIdx >= firstIdx ? { first: firstIdx, span: lastIdx - firstIdx + 1 } : undefined;
      })()
      : undefined;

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
              {loc.kind === "home" ? <House size={14} aria-hidden/> : <Building size={14} aria-hidden/>}
              <span>{locText(loc)}</span>
            </button>}
          </div>;
        })}
      </div>
    </div>}
    <div className="cal-allday" role="row" style={{ minHeight: "min(32%, " + (Math.max(1, rows + (shownAllDayGhost ? 1 : 0)) * 24 + 4) + "px)" }} aria-label={t("calendar.allDayRow")}>
      <span className="cal-gutter" aria-hidden/>
      <div className="cal-allday-days" role="gridcell">
        {days.map((day, index) => <div key={day} className="cal-allday-cell" style={{ gridColumn: index + 1 }} onPointerDown={startAllDayDrag(index)}/>)}
        {bars.map(bar => {
          if ("todo" in bar.occurrence) {
            const { todo } = bar.occurrence;
            return <TodoBlock key={todo.id} todo={todo} hour={HOUR} zone={zone} columnWidth={columnWidth} span short
              style={{ gridColumn: (bar.first + 1) + " / span " + bar.span, gridRow: bar.lane + 1 }}
              onOpen={() => todoActions.open(todo)} onComplete={() => todoActions.complete(todo)} onMove={move => todoActions.schedule(todo, move)}/>;
          }
          return <button key={`${bar.occurrence.id}`} type="button" className="cal-bar"
          data-event-id={bar.occurrence.event} data-occurrence-start={bar.occurrence.start} data-anchor-highlight={highlightedOccurrenceId === bar.occurrence.id ? "true" : undefined}
          onClick={(ev) => onOpen(bar.occurrence as Occurrence, ev.currentTarget)}
          style={{ gridColumn: `${bar.first + 1} / span ${bar.span}`, gridRow: bar.lane + 1, "--event": bar.occurrence.color } as CSSProperties}
          aria-label={`${label(bar.occurrence)}, ${bar.occurrence.time.kind === "allDay" ? t("calendar.allDay") : timeText(bar.occurrence.start, zone, locale)}`}>{label(bar.occurrence)}</button>;
        })}
        {shownAllDayGhost && <div className="cal-bar cal-ghost-bar" data-testid="cal-ghost-allday"
          style={{ gridColumn: `${shownAllDayGhost.first + 1} / span ${shownAllDayGhost.span}`, gridRow: lanes + 1 }}>
          {t("calendar.noTitle")}
        </div>}
        {dateMarks.map((mark) => <DueMark key={`due:${mark.todo.id}`} todo={mark.todo} timed={false} hour={HOUR} zone={zone} columnWidth={columnWidth}
          style={{ gridColumn: mark.column + 1, gridRow: lanes + (shownAllDayGhost ? 1 : 0) + mark.row + 1 }} onOpen={() => todoActions.open(mark.todo)} onMove={(move) => todoActions.moveDue(mark.todo, move)}/>)}
      </div>
    </div>
    <div className="cal-scroll" ref={scroller} role="rowgroup" tabIndex={0} aria-label={t("calendar.timeGrid")}>
      <div className="cal-hours" aria-hidden>{Array.from({ length: 24 }, (_, hour) => <span key={hour}>{hour ? hourText(hour, locale) : ""}</span>)}</div>
      <div className="cal-columns" ref={columns} role="row">
        {days.map((day) => <div key={day} className="cal-column" data-day={day} role="gridcell"
          aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })}
          onPointerDown={startTimeDrag(day)}>
          {busyLayout.blocks.filter((block) => block.day === day).map((block) => <div key={block.occurrence.id} className="cal-busy" role="note" style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 }}
            aria-label={t("calendar.personBusy", { name: (block.occurrence as unknown as { who: string }).who })}>{(block.occurrence as unknown as { who: string }).who}</div>)}
          {blocks.filter((block) => block.day === day).map((block) => {
            if ("todo" in block.occurrence) {
              const { todo } = block.occurrence;
              return <TodoBlock key={`todo:${todo.id}/${day}`} todo={todo} hour={HOUR} zone={zone} columnWidth={columnWidth} short={block.bottom - block.top < 45}
                style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 - 2, ...columnStyle(block) }}
                onOpen={() => todoActions.open(todo)} onComplete={() => todoActions.complete(todo)} onMove={(move) => todoActions.schedule(todo, move)}/>;
            }
            const occurrence = block.occurrence;
            const short = block.bottom - block.top < 45;
            const start = timeText(occurrence.start, zone, locale), end = timeText(occurrence.end, zone, locale);
            const dragHere = eventDrag?.id === occurrence.id && eventDrag.active ? eventDrag : undefined;
            const topPx = block.top * HOUR / 60 + (dragHere?.mode === "move" ? dragHere.dy : 0);
            const heightPx = Math.max(14, (block.bottom - block.top) * HOUR / 60 - 2 + (dragHere?.mode === "resize" ? dragHere.dy : 0));
            const editable = occurrence.canEdit && !occurrence.recurring;
            return <div key={`${occurrence.id}/${day}`}
              data-event-id={occurrence.event} data-occurrence-start={occurrence.start} data-anchor-highlight={highlightedOccurrenceId === occurrence.id ? "true" : undefined}
              className={`cal-event ${short ? "short" : ""} ${occurrence.invited ? "invited" : ""} ${editable ? "editable" : ""} ${dragHere ? "dragging" : ""}`}
              style={{
                top: topPx,
                height: heightPx,
                ...columnStyle(block),
                transform: dragHere?.mode === "move" && dragHere.dx ? `translateX(${dragHere.dx}px)` : undefined,
                "--event": occurrence.color,
              } as CSSProperties}>
              <button type="button" className="cal-event-body"
                onPointerDown={editable ? startEventPointer(occurrence, "move") : undefined}
                onClick={(ev) => {
                  if (eventDragSkipClick.current) return;
                  onOpen(occurrence, ev.currentTarget);
                }}
                aria-label={`${label(occurrence)}, ${start} – ${end}`}>
                <span className="cal-event-title">{occurrence.meeting && <Video size={14} aria-hidden/>}{label(occurrence)}</span>{short ? <span>, {start}</span> : <span className="cal-event-time">{start} – {end}</span>}
              </button>
              {editable && heightPx >= 24 && <span className="cal-event-resize" aria-hidden onPointerDown={startEventPointer(occurrence, "resize")}/>}
            </div>;
          })}
          {shownTimedGhost && shownTimedGhost.day === day && (
            <div className="cal-event cal-ghost-event" data-testid="cal-ghost-timed"
              style={{
                top: (shownTimedGhost.start * HOUR) / 60,
                height: Math.max(18, ((shownTimedGhost.end - shownTimedGhost.start) * HOUR) / 60 - 2),
                left: 0,
                width: "calc(100% - 8px)",
              }}>
              <span className="cal-event-title">{t("calendar.noTitle")}</span>
              <span className="cal-event-time">{formatClock(shownTimedGhost.start, locale)} – {formatClock(shownTimedGhost.end, locale)}</span>
            </div>
          )}
          {labels.filter((mark) => mark.day === day).map((mark) => <DueMark key={`due:${mark.todo.id}`} todo={mark.todo} timed hour={HOUR} zone={zone} columnWidth={columnWidth}
            style={{ top: mark.minutes * HOUR / 60, ...columnStyle(mark), "--label-offset": `${(mark.top - mark.minutes) * HOUR / 60}px` } as CSSProperties}
            onOpen={() => todoActions.open(mark.todo)} onMove={(move) => todoActions.moveDue(mark.todo, move)}/>)}
          {day === today && <div className="cal-now" style={{ top: nowMinutes * HOUR / 60 }} aria-hidden/>}
        </div>)}
      </div>
    </div>
  </div>;
}

function MonthGrid({ days, month, today, showWeekends, occurrences, highlightedOccurrenceId, todos, locations, activeGhost, onWorkLocation, onTodo, toLocal, zone, locale, onDay, onOpen, onSelectRange }: {
  days: PlainDate[]; month: number; today: PlainDate; showWeekends: boolean; occurrences: Occurrence[]; highlightedOccurrenceId?: string; todos: Todo[];
  locations: Map<string, ResolvedWorkLocation>; activeGhost?: GhostSelection;
  onWorkLocation: (day: PlainDate) => void;
  onTodo: (todo: Todo) => void; toLocal: (at: Instant) => string; zone: string; locale: string;
  onDay: (day: PlainDate) => void;
  onOpen: (occurrence: Occurrence, anchor: HTMLButtonElement) => void;
  onSelectRange: (start: PlainDate, end: PlainDate, anchor: AnchorRect) => void;
}) {
  const t = useT();
  const label = useLabel();
  const cols = showWeekends ? 7 : 5;
  const weeks = days.length / cols;
  const marks = dueMarks(todos.filter((todo) => todo.state !== "pending"), days, toLocal);
  const locText = (loc: ResolvedWorkLocation) => loc.buildingName ?? loc.label ?? t(`calendar.workloc.kind.${loc.kind}`);
  const [dragRange, setDragRange] = useState<{ anchor: PlainDate; current: PlainDate }>();
  const dragRef = useRef<{ anchor: PlainDate; current: PlainDate } | undefined>(undefined);

  const startCellDrag = (day: PlainDate) => (down: ReactPointerEvent<HTMLDivElement>) => {
    if (activeGhost || down.button !== 0) return;
    if ((down.target as HTMLElement).closest("button")) return;
    const initial = { anchor: day, current: day };
    dragRef.current = initial;
    setDragRange(initial);

    const onMove = (ev: PointerEvent) => {
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-month-day]");
      const hitDay = hit?.dataset.monthDay as PlainDate | undefined;
      if (hitDay && dragRef.current && hitDay !== dragRef.current.current) {
        dragRef.current = { ...dragRef.current, current: hitDay };
        setDragRange(dragRef.current);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const final = dragRef.current;
      dragRef.current = undefined;
      setDragRange(undefined);
      if (!final) return;
      const { start, end } = normalizedDateRange(final.anchor, final.current);
      const startEl = document.querySelector<HTMLElement>(`[data-month-day="${start}"]`);
      const endEl = document.querySelector<HTMLElement>(`[data-month-day="${end}"]`);
      const r1 = startEl?.getBoundingClientRect();
      const r2 = endEl?.getBoundingClientRect() ?? r1;
      if (r1 && r2) {
        const left = Math.min(r1.left, r2.left);
        const right = Math.max(r1.right, r2.right);
        onSelectRange(start, end, { left, top: r1.top, right, bottom: r2.bottom, width: right - left, height: r2.bottom - r1.top });
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const ghost = dragRange
    ? normalizedDateRange(dragRange.anchor, dragRange.current)
    : activeGhost?.kind === "days"
      ? { start: activeGhost.start, end: activeGhost.end }
      : undefined;

  return <div className="cal-month" role="grid" style={{ "--weeks": weeks, "--cols": cols } as CSSProperties}>
    <div className="cal-month-heads" role="row">{days.slice(0, cols).map((day) => <span key={day} role="columnheader">{dateText(day, locale, { weekday: "short" })}</span>)}</div>
    {Array.from({ length: weeks }, (_, week) => {
      const weekSlice = days.slice(week * cols, week * cols + cols);
      const ghostStartIdx = ghost ? weekSlice.findIndex((d) => d >= ghost.start && d <= ghost.end) : -1;
      const ghostEndIdx = ghost ? weekSlice.reduce((acc, d, idx) => (d >= ghost.start && d <= ghost.end ? idx : acc), -1) : -1;
      return <div key={week} role="row" className="cal-month-row">
        {weekSlice.map((day) => {
          const here = onDate(occurrences, day, toLocal);
          const due = [...marks.dates.filter(mark => days[mark.column] === day), ...marks.times.filter(mark => mark.day === day)];
          const blocks = todos.filter(todo => todo.planned && dateOf(toLocal(todo.planned.startAt)) <= day && toLocal(todo.planned.endAt) > day + "T00:00:00");
          const count = here.length + due.length + blocks.length;
          const limit = count > 3 ? 2 : 3;
          const loc = locations.get(day);
          const { day: number, month: monthOf } = parsePlainDate(day);
          const inGhost = Boolean(ghost && day >= ghost.start && day <= ghost.end);
          return <div key={day} data-month-day={day} role="gridcell"
            className={`cal-cell ${monthOf !== month ? "outside" : ""} ${inGhost ? "selecting" : ""}`}
            onPointerDown={startCellDrag(day)}>
            <button type="button" className={`cal-cell-date ${day === today ? "today" : ""}`} aria-current={day === today ? "date" : undefined}
              aria-label={number === 1
                ? `${dateText(day, locale, { month: "short", day: "numeric" })}, ${dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })}`
                : dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} onClick={() => onDay(day)}>
              {number === 1 ? dateText(day, locale, { month: "short", day: "numeric" }) : number}
            </button>
            {loc && <button type="button" className="cal-workloc-badge cal-workloc-month" data-testid={`workloc-${day}`} onClick={() => onWorkLocation(day)}>
              {loc.kind === "home" ? <House size={14} aria-hidden/> : <Building size={14} aria-hidden/>}
              <span>{locText(loc)}</span>
            </button>}
            {here.slice(0, limit).map((occurrence) => <button key={occurrence.id} type="button" className={inAllDayRow(occurrence) ? "cal-bar" : "cal-chip"}
              data-event-id={occurrence.event} data-occurrence-start={occurrence.start} data-anchor-highlight={highlightedOccurrenceId === occurrence.id ? "true" : undefined}
              onClick={(ev) => onOpen(occurrence, ev.currentTarget)}
              style={{ "--event": occurrence.color } as CSSProperties} aria-label={`${label(occurrence)}, ${inAllDayRow(occurrence) ? t("calendar.allDay") : timeText(occurrence.start, zone, locale)}`}>
              {occurrence.meeting ? <Video size={14} aria-hidden/> : !inAllDayRow(occurrence) && <span className="cal-dot" aria-hidden/>}{!inAllDayRow(occurrence) && <span className="cal-chip-time">{timeText(occurrence.start, zone, locale)}</span>}{label(occurrence)}
            </button>)}
            {due.slice(0, Math.max(0, limit - here.length)).map((mark) =>
              <button key={`due:${mark.todo.id}`} type="button" className={`cal-chip cal-due-chip ${mark.todo.overdue ? "overdue" : ""} ${mark.todo.state === "done" ? "done" : ""}`} onClick={() => onTodo(mark.todo)}
                aria-label={t(mark.todo.state === "done" ? "calendar.tasks.dueMarkDone" : "calendar.tasks.dueMark", { title: mark.todo.title, when: mark.todo.due?.at ? timeText(mark.todo.due.at, zone, locale) : t("calendar.allDay") })}>
                <span className="cal-due-word">{t("calendar.tasks.dueWord")}</span>{mark.todo.title}</button>)}
            {blocks.slice(0, Math.max(0, limit - here.length - due.length)).map((todo) =>
              <button key={`todo:${todo.id}`} type="button" className={`cal-chip cal-task-chip ${todo.state === "done" ? "done" : ""}`} onClick={() => onTodo(todo)}
                aria-label={t(todo.state === "done" ? "calendar.tasks.blockDone" : "calendar.tasks.block", { title: todo.title, start: timeText(todo.planned!.startAt, zone, locale), end: timeText(todo.planned!.endAt, zone, locale) })}>
                <span className="cal-dot cal-task-dot" aria-hidden/>{todo.title}</button>)}
            {count > limit && <button type="button" className="cal-more" onClick={() => onDay(day)}>{t("calendar.more", { count: count - limit })}</button>}
          </div>;
        })}
        {ghostStartIdx >= 0 && ghostEndIdx >= ghostStartIdx && (
          <div className="cal-bar cal-month-ghost" data-testid="cal-ghost-month"
            style={{
              insetInlineStart: `calc(${(ghostStartIdx / cols) * 100}% + 3px)`,
              width: `calc(${((ghostEndIdx - ghostStartIdx + 1) / cols) * 100}% - 10px)`,
            }}>
            {t("calendar.noTitle")}
          </div>
        )}
      </div>;
    })}
  </div>;
}
