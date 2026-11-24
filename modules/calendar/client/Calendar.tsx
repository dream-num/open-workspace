import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { useSession } from "@open-workspace/client-core/account";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { ChevronLeft, ChevronRight, EllipsisVertical, Menu, Plus, X } from "@open-workspace/client-core/ui/icons";
import type { Instant, PlainDate, WeekDay } from "@open-workspace/core/localization";
import { createTimeService, dateOf, localMilliseconds, parsePlainDate } from "@open-workspace/intl/time";
import { calendarApi, members, type BusyAnswer, type CalendarView, type EventView, type Member, type Occurrence } from "./api";
import { EventDetails, NewCalendarDialog, SharingDialog } from "./Dialogs";
import { EventDialog, type Draft } from "./EventDialog";
import { dateText, datesText, hourText, offsetLabel, timeText } from "./format";
import { daysOf, inAllDayRow, layOut, monthDays, onDate, placeOf, routeOf, step, type Place, type View } from "./layout";
import "./calendar.css";

/*
 * Calendar, laid out as Google Calendar (docs/ui/calendar.md): the bar with Today, the arrows, the period and the
 * view; on the left Create, the small month, people whose free and busy to show, and the calendars; the grid of a day,
 * a week or a month on a white panel. An hour is 48px; today's date sits in a filled circle; the time now is a red
 * line. Everything shown comes from the calendar's capabilities, and changes made elsewhere arrive live (K2).
 */

const HOUR = 48;
const time = createTimeService();
const hidden = (owner: string) => `ow.calendar.hidden.${owner}`;

type Dialog =
  | { kind: "new"; draft: Draft }
  | { kind: "details"; occurrence: Occurrence }
  | { kind: "edit"; event: EventView; occurrence: Occurrence }
  | { kind: "sharing"; calendar: CalendarView }
  | { kind: "newCalendar" };

/** Someone whose free and busy is drawn beside one's own events. */
interface Other { id: string; name: string; answer?: BusyAnswer }

export default function Calendar({ app, route }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const me = who?.principal?.user.id ?? "";
  const preferences = useLocalizationPreferences();
  const zone = preferences?.context.timeZone ?? deviceTimeZone();
  const firstDay = (preferences?.context.firstDayOfWeek ?? 7) as WeekDay;
  const today = time.today(zone);
  const place = placeOf(route, today);
  const days = useMemo(() => daysOf(place, firstDay), [place.view, place.date, firstDay]);
  const from = time.dayBounds(days[0], zone).start, to = time.dayBounds(days[days.length - 1], zone).end;
  const [drawer, setDrawer] = useState(() => window.matchMedia?.("(min-width: 900px)").matches ?? true);
  const [calendars, setCalendars] = useState<CalendarView[]>([]);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(hidden(me)) ?? "[]") as string[]));
  const [occurrences, setOccurrences] = useState<Occurrence[]>([]);
  const [others, setOthers] = useState<Other[]>([]);
  const [directory, setDirectory] = useState<Member[]>([]);
  const [search, setSearch] = useState("");
  const [dialog, setDialog] = useState<Dialog>();
  const [snack, setSnack] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [mini, setMini] = useState(place.date);
  useEffect(() => setMini(place.date), [place.date]);

  const go = (next: Partial<Place>) => { location.hash = routeOf({ ...place, ...next }); };
  const loadCalendars = useCallback(() => void calendarApi.calendars().then(setCalendars, (failure: Error) => setProblem(failure.message)), []);
  const load = useCallback(() => {
    void calendarApi.events({ from, to, timeZone: zone }).then((found) => { setOccurrences(found); setProblem(undefined); }, (failure: Error) => setProblem(failure.message));
  }, [from, to, zone]);
  useEffect(loadCalendars, [loadCalendars]);
  useEffect(load, [load]);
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
  const soon = useRef<number>(undefined);
  useLiveEvents(["calendar.*"], () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; load(); loadCalendars(); }, 150);
  });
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
  const saved = (message: string) => { setDialog(undefined); setSnack(message); load(); };
  const mine = calendars.filter((calendar) => calendar.owner.id === me);
  const theirs = calendars.filter((calendar) => calendar.owner.id !== me);

  const title = place.view === "month" ? dateText(place.date, locale, { month: "long", year: "numeric" })
    : place.view === "day" ? dateText(place.date, locale, { month: "long", day: "numeric", year: "numeric" })
    : datesText(days[0], days[6], locale, { month: "long", year: "numeric" });
  const viewNames: Record<View, string> = { day: t("calendar.view.day"), week: t("calendar.view.week"), month: t("calendar.view.month") };

  const navigation = <div className="cal-nav">
    <button type="button" className="cal-round" aria-label={t("calendar.mainMenu")} title={t("calendar.mainMenu")} aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>
    <button type="button" className="cal-today" onClick={() => go({ date: today })}>{t("calendar.today")}</button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.previous.${place.view}`)} title={t(`calendar.previous.${place.view}`)} onClick={() => go({ date: step(place, -1) })}><ChevronLeft size={20}/></button>
    <button type="button" className="cal-round small" aria-label={t(`calendar.next.${place.view}`)} title={t(`calendar.next.${place.view}`)} onClick={() => go({ date: step(place, 1) })}><ChevronRight size={20}/></button>
    <h1 className="cal-period">{title}</h1>
    <select className="cal-view" aria-label={t("calendar.view")} value={place.view} onChange={(change) => go({ view: change.target.value as View })}>
      {(["day", "week", "month"] as const).map((view) => <option key={view} value={view}>{viewNames[view]}</option>)}
    </select>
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

  return <div className={`cal-page ${drawer ? "with-drawer" : ""}`}>
    <ProductBar app={app} navigation={navigation}/>
    <div className="cal-body">
      {drawer && <aside className="cal-side" aria-label={t("calendar.sidePanel")}>
        <button type="button" className="cal-create" onClick={() => setDialog({ kind: "new", draft: { date: place.date } })}><Plus size={24}/>{t("calendar.create")}</button>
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
            onChange={(change) => setSearch(change.target.value)} onKeyDown={(key) => { if (key.key === "Enter") { key.preventDefault(); addOther(); } }}/>
          <datalist id="cal-people">{directory.map((member) => <option key={member.userId} value={member.name}>{member.email}</option>)}</datalist>
          {others.length > 0 && <ul aria-label={t("calendar.peopleShown")}>{others.map((other) => <li key={other.id}>
            <span>{other.name}</span>{other.answer?.error && <span className="cal-muted"> · {t("calendar.notShared")}</span>}
            <button type="button" className="cal-round tiny" aria-label={t("calendar.hidePerson", { name: other.name })} onClick={() => setOthers(others.filter((entry) => entry.id !== other.id))}><X size={14}/></button>
          </li>)}</ul>}
        </div>
        <CalendarList heading={t("calendar.myCalendars")} calendars={mine} unchecked={unchecked} onToggle={toggle} onSettings={(calendar) => setDialog({ kind: "sharing", calendar })}/>
        <CalendarList heading={t("calendar.otherCalendars")} calendars={theirs} unchecked={unchecked} onToggle={toggle}
          action={<button type="button" className="cal-round tiny" aria-label={t("calendar.createCalendar")} title={t("calendar.createCalendar")} onClick={() => setDialog({ kind: "newCalendar" })}><Plus size={18}/></button>}/>
      </aside>}
      <main className="cal-panel" aria-label={title}>
        {problem && <p className="cal-problem" role="alert">{problem}</p>}
        {place.view === "month"
          ? <MonthGrid days={days} month={parsePlainDate(place.date).month} today={today} occurrences={shown} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })} onOpen={(occurrence) => setDialog({ kind: "details", occurrence })}
            onNew={(day) => setDialog({ kind: "new", draft: { date: day, allDay: true } })}/>
          : <TimeGrid days={days} today={today} occurrences={shown} busy={busyBlocks} toLocal={toLocal} zone={zone} locale={locale}
            onDay={(day) => go({ view: "day", date: day })} onOpen={(occurrence) => setDialog({ kind: "details", occurrence })}
            onNew={(draft) => setDialog({ kind: "new", draft })}/>}
      </main>
    </div>
    {snack && <div className="cal-snackbar" role="status">{snack}<button type="button" className="cal-round tiny" aria-label={t("calendar.close")} onClick={() => setSnack(undefined)}><X size={16}/></button></div>}
    {dialog?.kind === "new" && <EventDialog draft={dialog.draft} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)} onSaved={saved}/>}
    {dialog?.kind === "edit" && <EventDialog event={dialog.event} occurrence={dialog.occurrence} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)} onSaved={saved}/>}
    {dialog?.kind === "details" && <EventDetails occurrence={dialog.occurrence} calendars={calendars} zone={zone} onClose={() => setDialog(undefined)}
      onEdit={(event) => setDialog({ kind: "edit", event, occurrence: dialog.occurrence })} onDeleted={saved}/>}
    {dialog?.kind === "sharing" && <SharingDialog calendar={dialog.calendar} onClose={() => setDialog(undefined)} onChanged={loadCalendars}/>}
    {dialog?.kind === "newCalendar" && <NewCalendarDialog onClose={() => setDialog(undefined)} onMade={() => { setDialog(undefined); loadCalendars(); }}/>}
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

function TimeGrid({ days, today, occurrences, busy, toLocal, zone, locale, onDay, onOpen, onNew }: {
  days: PlainDate[]; today: PlainDate; occurrences: Occurrence[]; busy: { id: string; who: string; start: Instant; end: Instant }[];
  toLocal: (at: Instant) => string; zone: string; locale: string; onDay: (day: PlainDate) => void; onOpen: (occurrence: Occurrence) => void; onNew: (draft: Draft) => void;
}) {
  const t = useT();
  const label = useLabel();
  const { bars, blocks } = layOut(occurrences, days, toLocal);
  const busyLayout = layOut(busy.map((span) => ({ ...span, time: { kind: "instant" as const, start: span.start, end: span.end } })), days, toLocal);
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 60_000); return () => window.clearInterval(timer); }, []);
  // The grid opens at the start of a working morning, as Google Calendar scrolls it.
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 7 * HOUR; }, []);
  const nowLocal = toLocal(new Date(now).toISOString());
  const nowMinutes = (localMilliseconds(nowLocal) - localMilliseconds(`${dateOf(nowLocal)}T00:00:00`)) / 60_000;
  const lanes = Math.max(0, ...bars.map((bar) => bar.lane + 1));
  const slot = (day: PlainDate) => (click: MouseEvent<HTMLDivElement>) => {
    if (click.target !== click.currentTarget) return;
    const minutes = Math.floor((click.nativeEvent.offsetY / HOUR) * 2) * 30;
    onNew({ date: day, minutes: Math.min(minutes, 23 * 60) });
  };
  return <div className="cal-time" style={{ "--days": days.length } as CSSProperties}>
    <div className="cal-heads" role="row">
      <span className="cal-gutter cal-zone">{offsetLabel(zone, new Date(now))}</span>
      {days.map((day) => <div key={day} role="columnheader" className={`cal-head ${day === today ? "today" : ""}`}>
        <span className="cal-weekday">{dateText(day, locale, { weekday: "short" })}</span>
        <button type="button" className="cal-date" aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} aria-current={day === today ? "date" : undefined}
          onClick={() => onDay(day)}>{parsePlainDate(day).day}</button>
      </div>)}
    </div>
    <div className="cal-allday" style={{ minHeight: Math.max(1, lanes) * 24 + 4 }} aria-label={t("calendar.allDayRow")}>
      <span className="cal-gutter"/>
      <div className="cal-allday-days">
        {days.map((day, index) => <div key={day} className="cal-allday-cell" style={{ gridColumn: index + 1 }} onClick={() => onNew({ date: day, allDay: true })}/>)}
        {bars.map((bar) => <button key={`${bar.occurrence.id}`} type="button" className="cal-bar" onClick={() => onOpen(bar.occurrence)}
          style={{ gridColumn: `${bar.first + 1} / span ${bar.span}`, gridRow: bar.lane + 1, "--event": bar.occurrence.color } as CSSProperties}
          aria-label={`${label(bar.occurrence)}, ${bar.occurrence.time.kind === "allDay" ? t("calendar.allDay") : timeText(bar.occurrence.start, zone, locale)}`}>{label(bar.occurrence)}</button>)}
      </div>
    </div>
    <div className="cal-scroll" ref={scroller}>
      <div className="cal-hours" aria-hidden>{Array.from({ length: 24 }, (_, hour) => <span key={hour}>{hour ? hourText(hour, locale) : ""}</span>)}</div>
      <div className="cal-columns">
        {days.map((day) => <div key={day} className="cal-column" role="gridcell" aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} onClick={slot(day)}>
          {busyLayout.blocks.filter((block) => block.day === day).map((block) => <div key={block.occurrence.id} className="cal-busy" style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 }}
            aria-label={t("calendar.personBusy", { name: (block.occurrence as unknown as { who: string }).who })}>{(block.occurrence as unknown as { who: string }).who}</div>)}
          {blocks.filter((block) => block.day === day).map((block) => {
            const occurrence = block.occurrence;
            const short = block.bottom - block.top < 45;
            const start = timeText(occurrence.start, zone, locale), end = timeText(occurrence.end, zone, locale);
            return <button key={`${occurrence.id}/${day}`} type="button" className={`cal-event ${short ? "short" : ""} ${occurrence.invited ? "invited" : ""}`} onClick={() => onOpen(occurrence)}
              style={{ top: block.top * HOUR / 60, height: (block.bottom - block.top) * HOUR / 60 - 2, left: `calc(${block.column} * (100% - 8px) / ${block.columns})`,
                width: `calc((100% - 8px) / ${block.columns})`, "--event": occurrence.color } as CSSProperties}
              aria-label={`${label(occurrence)}, ${start} – ${end}`}>
              <span className="cal-event-title">{label(occurrence)}</span>{short ? <span>, {start}</span> : <span className="cal-event-time">{start} – {end}</span>}
            </button>;
          })}
          {day === today && <div className="cal-now" style={{ top: nowMinutes * HOUR / 60 }} aria-hidden/>}
        </div>)}
      </div>
    </div>
  </div>;
}

function MonthGrid({ days, month, today, occurrences, toLocal, zone, locale, onDay, onOpen, onNew }: {
  days: PlainDate[]; month: number; today: PlainDate; occurrences: Occurrence[]; toLocal: (at: Instant) => string; zone: string; locale: string;
  onDay: (day: PlainDate) => void; onOpen: (occurrence: Occurrence) => void; onNew: (day: PlainDate) => void;
}) {
  const t = useT();
  const label = useLabel();
  return <div className="cal-month" role="grid" style={{ "--weeks": days.length / 7 } as CSSProperties}>
    <div className="cal-month-heads" role="row">{days.slice(0, 7).map((day) => <span key={day} role="columnheader">{dateText(day, locale, { weekday: "short" })}</span>)}</div>
    {Array.from({ length: days.length / 7 }, (_, week) => <div key={week} role="row" className="cal-month-row">
      {days.slice(week * 7, week * 7 + 7).map((day) => {
        const here = onDate(occurrences, day, toLocal);
        const { day: number, month: monthOf } = parsePlainDate(day);
        return <div key={day} role="gridcell" className={`cal-cell ${monthOf !== month ? "outside" : ""}`} onClick={(click) => { if (click.target === click.currentTarget) onNew(day); }}>
          <button type="button" className={`cal-cell-date ${day === today ? "today" : ""}`} aria-current={day === today ? "date" : undefined}
            aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric" })} onClick={() => onDay(day)}>
            {number === 1 ? dateText(day, locale, { month: "short", day: "numeric" }) : number}
          </button>
          {here.slice(0, 3).map((occurrence) => <button key={occurrence.id} type="button" className={inAllDayRow(occurrence) ? "cal-bar" : "cal-chip"} onClick={() => onOpen(occurrence)}
            style={{ "--event": occurrence.color } as CSSProperties} aria-label={`${label(occurrence)}, ${inAllDayRow(occurrence) ? t("calendar.allDay") : timeText(occurrence.start, zone, locale)}`}>
            {!inAllDayRow(occurrence) && <span className="cal-dot" aria-hidden/>}{!inAllDayRow(occurrence) && <span className="cal-chip-time">{timeText(occurrence.start, zone, locale)}</span>}{label(occurrence)}
          </button>)}
          {here.length > 3 && <button type="button" className="cal-more" onClick={() => onDay(day)}>{t("calendar.more", { count: here.length - 3 })}</button>}
        </div>;
      })}
    </div>)}
  </div>;
}
