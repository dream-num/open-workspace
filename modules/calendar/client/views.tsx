import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { CalendarEvent, CalendarSummary } from "@open-workspace/calendar-contracts";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { EventChanges } from "./api";
import type { Draft } from "./dialogs";
import { formatDate, formatHour, formatLocalTime, formatTimeRange } from "./format";
import { addDays, daysBetween, daysCovered, inAllDayRow, layOut, localAt, minutesBetweenLocal, nowLocal, shownTimes, type Placed } from "./time";

type T = (id: string, params?: Record<string, string | number>) => string;
/** A free and busy span of a calendar the person may only see as busy. */
export interface Busy { start: Instant; end: Instant; calendar: CalendarSummary }

/** Google Calendar's grid: 48px an hour, labels in a 48px column, events in 15-minute steps. */
const HOUR = 48;
const SNAP = 15;
const px = (minutes: number) => (minutes / 60) * HOUR;

export const eventTitle = (t: T, event: CalendarEvent) =>
  event.id.startsWith("busy:") ? event.title : event.restricted ? t("calendar.busy") : event.title || t("calendar.noTitle");

function busyEvents(t: T, busy: Busy[]): CalendarEvent[] {
  return busy.map((block) => ({
    id: `busy:${block.calendar.id}:${block.start}`, calendar: block.calendar.id, title: t("calendar.busyFor", { name: block.calendar.owner.name }), allDay: false,
    start: block.start, end: block.end, startInstant: block.start, endInstant: block.end, dst: { skipped: "shiftForward", repeated: "earlier" },
    transparency: "busy", visibility: "default", organizer: block.calendar.owner, attendees: [], attachments: [], restricted: true, canEdit: false, version: 0,
    color: block.calendar.color, createdAt: block.start, updatedAt: block.start,
  }));
}
const isBusyBlock = (event: CalendarEvent) => event.id.startsWith("busy:");

/** The label of an event for people who cannot see it: its title, when it is, and whether it was answered. */
function described(t: T, locale: string, zone: TimeZoneId, event: CalendarEvent) {
  const when = event.allDay ? formatDate(locale, event.start, { dateStyle: "long" })
    : `${formatTimeRange(locale, shownTimes(event, zone).start, shownTimes(event, zone).end)}, ${formatDate(locale, shownTimes(event, zone).start.slice(0, 10), { dateStyle: "long" })}`;
  const answer = event.myResponse && event.myResponse !== "accepted" ? `, ${t(`calendar.response.${event.myResponse}`)}` : "";
  return `${eventTitle(t, event)}, ${when}${answer}`;
}

interface GridProps {
  t: T; locale: string; zone: TimeZoneId; zoneLabel: string; days: PlainDate[]; today: PlainDate; events: CalendarEvent[]; busy: Busy[];
  colorOf: (event: CalendarEvent) => string; draft?: Draft;
  onDay: (day: PlainDate) => void; onOpen: (event: CalendarEvent, anchor: DOMRect) => void; onCreate: (draft: Draft, anchor: DOMRect) => void;
  onMove: (event: CalendarEvent, changes: EventChanges) => void;
}

/** What a pointer is doing in the grid: making a new event, moving one, or stretching one. */
type Gesture = { kind: "create"; day: PlainDate; from: number; to: number }
  | { kind: "move" | "stretch"; event: CalendarEvent; dayShift: number; minuteShift: number; startX: number; startY: number; moved: boolean; element: HTMLElement } | undefined;

/** The day and week views: headings, the all-day row and the hours. */
export function TimeGrid({ t, locale, zone, zoneLabel, days, today, events, busy, colorOf, draft, onDay, onOpen, onCreate, onMove }: GridProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const columns = useRef<HTMLDivElement>(null);
  const [gesture, setGesture] = useState<Gesture>();
  const [now, setNow] = useState(() => nowLocal(zone));
  useEffect(() => { const timer = setInterval(() => setNow(nowLocal(zone)), 60_000); return () => clearInterval(timer); }, [zone]);
  // Opens on the working day, as Google Calendar does, a little before eight.
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = px(7.5 * 60); }, []);
  const all = [...events, ...busyEvents(t, busy)];
  const timed = layOut(all, days, zone);
  const allDay = all.filter((event) => inAllDayRow(event, zone));
  const lanes = laneOf(allDay, days, zone);
  const laneCount = Math.max(0, ...[...lanes.values()].map((lane) => lane + 1));

  const at = (event: { clientX: number; clientY: number }) => {
    const box = columns.current!.getBoundingClientRect();
    const day = Math.min(days.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * days.length)));
    const minutes = Math.min(1440, Math.max(0, Math.floor(((event.clientY - box.top) / HOUR) * 60 / SNAP) * SNAP));
    return { day, minutes };
  };
  const startCreate = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest(".cal-event")) return;
    const { day, minutes } = at(event);
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    setGesture({ kind: "create", day: days[day], from: minutes, to: minutes + SNAP });
  };
  const startMove = (event: ReactPointerEvent<HTMLElement>, target: CalendarEvent, kind: "move" | "stretch") => {
    if (event.button !== 0 || isBusyBlock(target)) return;
    event.stopPropagation();
    columns.current!.setPointerCapture(event.pointerId);
    const element = (event.target as HTMLElement).closest(".cal-event") as HTMLElement;
    setGesture({ kind, event: target, dayShift: 0, minuteShift: 0, startX: event.clientX, startY: event.clientY, moved: false, element });
  };
  const track = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!gesture) return;
    if (gesture.kind === "create") {
      const { minutes } = at(event);
      setGesture({ ...gesture, to: Math.max(gesture.from + SNAP, minutes + SNAP) });
      return;
    }
    const box = columns.current!.getBoundingClientRect();
    const dayShift = gesture.kind === "move" ? Math.round((event.clientX - gesture.startX) / (box.width / days.length)) : 0;
    const minuteShift = Math.round(((event.clientY - gesture.startY) / HOUR) * 60 / SNAP) * SNAP;
    // An event that cannot be changed opens and does not move.
    const moved = gesture.event.canEdit && (gesture.moved || Math.abs(event.clientX - gesture.startX) > 4 || Math.abs(event.clientY - gesture.startY) > 4);
    setGesture({ ...gesture, dayShift, minuteShift, moved });
  };
  const finish = (event: ReactPointerEvent<HTMLDivElement>) => {
    const done = gesture;
    setGesture(undefined);
    if (!done) return;
    if (done.kind === "create") {
      const box = (event.currentTarget as HTMLElement).querySelector(".cal-ghost")?.getBoundingClientRect() ?? new DOMRect(event.clientX, event.clientY, 0, 0);
      // A click without a drag asks for the default length; a drag gives its own.
      onCreate({ start: localAt(done.day, done.from), minutes: done.to - done.from > SNAP ? done.to - done.from : 0, allDay: false }, box);
      return;
    }
    if (!done.moved) {
      onOpen(done.event, done.element.getBoundingClientRect());
      return;
    }
    // Moved on the person's clock: the event takes the new local times in their zone.
    const { start, end } = shownTimes(done.event, zone);
    const changes: EventChanges = done.kind === "move"
      ? { start: shiftLocal(start, done.dayShift, done.minuteShift), end: shiftLocal(end, done.dayShift, done.minuteShift), timeZone: zone }
      : { start, end: shiftLocal(end, 0, Math.max(SNAP - minutesBetweenLocal(start, end), done.minuteShift)), timeZone: zone };
    onMove(done.event, changes);
  };

  const ghost = gesture?.kind === "create" ? gesture : draft && !draft.allDay && days.includes(draft.start.slice(0, 10))
    ? { day: draft.start.slice(0, 10), from: Number(draft.start.slice(11, 13)) * 60 + Number(draft.start.slice(14, 16)), to: Number(draft.start.slice(11, 13)) * 60 + Number(draft.start.slice(14, 16)) + (draft.minutes || 60) } : undefined;

  return <div className="cal-grid" style={{ ["--cal-days" as string]: days.length }}>
    <div className="cal-heads">
      <div className="cal-zone" title={zone}>{zoneLabel}</div>
      {days.map((day) => <div key={day} className={`cal-head ${day === today ? "today" : ""} ${day < today ? "past" : ""}`}>
        <span className="cal-weekday">{formatDate(locale, day, { weekday: "short" })}</span>
        <button type="button" className="cal-date" aria-label={formatDate(locale, day, { dateStyle: "full" })} aria-current={day === today ? "date" : undefined} onClick={() => onDay(day)}>
          {formatDate(locale, day, { day: "numeric" })}
        </button>
      </div>)}
    </div>
    <div className="cal-allday" style={{ ["--cal-lanes" as string]: Math.max(1, laneCount) }}>
      <div className="cal-allday-label"/>
      <div className="cal-allday-days">
        {days.map((day, index) => <div key={day} className="cal-allday-cell" style={{ gridColumn: index + 1, gridRow: `1 / span ${Math.max(1, laneCount)}` }}
          onDoubleClick={(event) => onCreate({ start: day, minutes: 0, allDay: true }, (event.currentTarget as HTMLElement).getBoundingClientRect())}/>)}
        {allDay.map((event) => {
          const { first, last } = daysCovered(event, zone);
          const from = Math.max(0, daysBetween(days[0], first));
          const to = Math.min(days.length - 1, daysBetween(days[0], last));
          if (to < 0 || from > days.length - 1) return null;
          return <button key={event.id} type="button" className={`cal-bar-event ${event.myResponse === "declined" ? "declined" : ""}`}
            style={{ gridColumn: `${from + 1} / ${to + 2}`, gridRow: (lanes.get(event.id) ?? 0) + 1, background: colorOf(event) }}
            aria-label={described(t, locale, zone, event)} onClick={(click) => !isBusyBlock(event) && onOpen(event, click.currentTarget.getBoundingClientRect())}>
            {eventTitle(t, event)}
          </button>;
        })}
      </div>
    </div>
    <div className="cal-scroll" ref={scroller}>
      <div className="cal-hours" aria-hidden="true">{Array.from({ length: 24 }, (_, hour) => <div key={hour} className="cal-hour"><span>{hour ? formatHour(locale, hour) : ""}</span></div>)}</div>
      <div className="cal-columns" ref={columns} onPointerDown={startCreate} onPointerMove={track} onPointerUp={finish} onPointerCancel={() => setGesture(undefined)}>
        {days.map((day) => <div key={day} className={`cal-column ${day === today ? "today" : ""}`} role="gridcell" aria-label={formatDate(locale, day, { dateStyle: "full" })}>
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="cal-slot"/>)}
          {day === now.slice(0, 10) && <div className="cal-now" style={{ top: px(minutesBetweenLocal(`${day}T00:00:00`, now)) }} aria-hidden="true"/>}
          {ghost?.day === day && <div className="cal-ghost" style={{ top: px(ghost.from), height: px(ghost.to - ghost.from) - 2 }}>
            <span>{t("calendar.noTitle")}</span><small>{formatTimeRange(locale, localAt(day, ghost.from), localAt(day, Math.min(1439, ghost.to)))}</small>
          </div>}
          {timed.filter((piece) => piece.day === day).map((piece) => <EventBlock key={`${piece.event.id}:${day}`} t={t} locale={locale} zone={zone} piece={piece}
            color={colorOf(piece.event)} moving={gesture && gesture.kind !== "create" && gesture.event.id === piece.event.id && gesture.moved ? gesture : undefined}
            onPointerDown={startMove} onOpen={onOpen}/>)}
        </div>)}
      </div>
    </div>
  </div>;
}

const shiftLocal = (local: string, days: number, minutes: number) => {
  const moved = addDays(local.slice(0, 10), days);
  const total = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16)) + minutes;
  const dayShift = Math.floor(total / 1440);
  const rest = total - dayShift * 1440;
  return localAt(addDays(moved, dayShift), rest);
};

function EventBlock({ t, locale, zone, piece, color, moving, onPointerDown, onOpen }: {
  t: T; locale: string; zone: TimeZoneId; piece: Placed; color: string; moving?: { kind: "move" | "stretch"; dayShift: number; minuteShift: number };
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, target: CalendarEvent, kind: "move" | "stretch") => void; onOpen: (event: CalendarEvent, anchor: DOMRect) => void;
}) {
  const { event } = piece;
  const { start, end } = shownTimes(event, zone);
  const top = piece.top + (moving?.kind === "move" ? moving.minuteShift : 0);
  const bottom = piece.bottom + (moving ? moving.minuteShift : 0);
  const short = piece.bottom - piece.top < 45;
  const width = 100 / piece.columns;
  return <div role="button" tabIndex={0} className={`cal-event ${isBusyBlock(event) ? "busy" : ""} ${event.myResponse === "declined" ? "declined" : ""} ${event.myResponse === "needsAction" ? "unanswered" : ""} ${moving ? "moving" : ""}`}
    style={{ top: px(top), height: Math.max(px(bottom - top) - 2, 10), left: `${piece.column * width}%`, width: `calc(${piece.columns > 1 && piece.column < piece.columns - 1 ? width * 1.4 : width}% - 4px)`,
      ["--cal-event" as string]: color, transform: moving?.kind === "move" && moving.dayShift ? `translateX(${moving.dayShift * 100}%)` : undefined, zIndex: moving ? 5 : piece.column + 1 }}
    aria-label={described(t, locale, zone, event)}
    onPointerDown={(pointer) => onPointerDown(pointer, event, "move")}
    onKeyDown={(key) => { if ((key.key === "Enter" || key.key === " ") && !isBusyBlock(event)) { key.preventDefault(); onOpen(event, key.currentTarget.getBoundingClientRect()); } }}>
    <span className="cal-event-title">{eventTitle(t, event)}{short && <span className="cal-event-time">, {formatLocalTime(locale, start)}</span>}</span>
    {!short && <span className="cal-event-time">{formatTimeRange(locale, start, end)}</span>}
    {!short && event.location && !event.restricted && <span className="cal-event-time">{event.location}</span>}
    {event.canEdit && !piece.continues && <span className="cal-stretch" aria-hidden="true" onPointerDown={(pointer) => onPointerDown(pointer, event, "stretch")}/>}
  </div>;
}

/** Which row of the all-day area each bar takes, so that bars that share days do not cover each other. */
function laneOf(events: CalendarEvent[], days: PlainDate[], zone: TimeZoneId) {
  const lanes = new Map<string, number>();
  const taken: Set<number>[] = days.map(() => new Set());
  const sorted = [...events].sort((left, right) => daysCovered(left, zone).first.localeCompare(daysCovered(right, zone).first) || daysBetween(daysCovered(right, zone).first, daysCovered(right, zone).last) - daysBetween(daysCovered(left, zone).first, daysCovered(left, zone).last));
  for (const event of sorted) {
    const { first, last } = daysCovered(event, zone);
    const from = Math.max(0, daysBetween(days[0], first));
    const to = Math.min(days.length - 1, daysBetween(days[0], last));
    if (to < from) continue;
    let lane = 0;
    while (taken.slice(from, to + 1).some((set) => set.has(lane))) lane++;
    for (let index = from; index <= to; index++) taken[index].add(lane);
    lanes.set(event.id, lane);
  }
  return lanes;
}

/** The month view: whole weeks, the events of each day, and how many more there are. */
export function MonthView({ t, locale, zone, days, month, today, events, colorOf, onDay, onOpen, onCreate }: {
  t: T; locale: string; zone: TimeZoneId; days: PlainDate[]; month: string; today: PlainDate; events: CalendarEvent[];
  colorOf: (event: CalendarEvent) => string; onDay: (day: PlainDate) => void; onOpen: (event: CalendarEvent, anchor: DOMRect) => void; onCreate: (day: PlainDate, anchor: DOMRect) => void;
}) {
  const shown = 3;
  const weeks = Array.from({ length: days.length / 7 }, (_, index) => days.slice(index * 7, index * 7 + 7));
  const on = (day: PlainDate) => events.filter((event) => { const { first, last } = daysCovered(event, zone); return first <= day && last >= day; })
    .sort((left, right) => Number(right.allDay) - Number(left.allDay) || (left.startInstant ?? "").localeCompare(right.startInstant ?? ""));
  return <div className="cal-month" role="grid" style={{ ["--cal-weeks" as string]: weeks.length }}>
    <div className="cal-month-heads" role="row">{weeks[0].map((day) => <div key={day} role="columnheader">{formatDate(locale, day, { weekday: "short" })}</div>)}</div>
    {weeks.map((week) => <div key={week[0]} className="cal-month-week" role="row">
      {week.map((day) => {
        const list = on(day);
        return <div key={day} role="gridcell" aria-label={formatDate(locale, day, { dateStyle: "full" })} className={`cal-month-day ${day.slice(0, 7) !== month ? "outside" : ""}`}
          onClick={(click) => { if (click.target === click.currentTarget) onCreate(day, click.currentTarget.getBoundingClientRect()); }}>
          <button type="button" className={`cal-month-date ${day === today ? "today" : ""}`} onClick={() => onDay(day)}>
            {formatDate(locale, day, day.slice(8) === "01" ? { month: "short", day: "numeric" } : { day: "numeric" })}
          </button>
          {list.slice(0, shown).map((event) => <button key={event.id} type="button" className={`cal-chip ${event.allDay ? "filled" : ""} ${event.myResponse === "declined" ? "declined" : ""}`}
            style={{ ["--cal-event" as string]: colorOf(event) }} aria-label={described(t, locale, zone, event)}
            onClick={(click) => onOpen(event, click.currentTarget.getBoundingClientRect())}>
            {!event.allDay && <i aria-hidden="true"/>}
            {!event.allDay && <span className="cal-chip-time">{formatLocalTime(locale, shownTimes(event, zone).start)}</span>}
            <span>{eventTitle(t, event)}</span>
          </button>)}
          {list.length > shown && <button type="button" className="cal-more" onClick={() => onDay(day)}>{t("calendar.more", { count: list.length - shown })}</button>}
        </div>;
      })}
    </div>)}
  </div>;
}

/** The schedule: the days that have events, each with its events in order. */
export function AgendaView({ t, locale, zone, days, events, colorOf, today, onOpen, heading }: {
  t: T; locale: string; zone: TimeZoneId; days: PlainDate[]; events: CalendarEvent[]; colorOf: (event: CalendarEvent) => string; today: PlainDate;
  onOpen: (event: CalendarEvent, anchor: DOMRect) => void; heading?: string;
}) {
  const byDay = days.map((day) => ({ day, list: events.filter((event) => { const { first, last } = daysCovered(event, zone); return first <= day && last >= day; }) })).filter((entry) => entry.list.length);
  return <div className="cal-agenda">
    {heading && <h2 className="cal-agenda-heading">{heading}</h2>}
    {!byDay.length && <p className="cal-empty">{t("calendar.nothingPlanned")}</p>}
    {byDay.map(({ day, list }) => <section key={day} className="cal-agenda-day" aria-label={formatDate(locale, day, { dateStyle: "full" })}>
      <div className={`cal-agenda-date ${day === today ? "today" : ""}`}>
        <span className="cal-agenda-number">{formatDate(locale, day, { day: "numeric" })}</span>
        <span>{formatDate(locale, day, { month: "short", weekday: "short" })}</span>
      </div>
      <ul>{list.map((event) => <li key={event.id}>
        <button type="button" aria-label={described(t, locale, zone, event)} onClick={(click) => onOpen(event, click.currentTarget.getBoundingClientRect())}>
          <i style={{ background: colorOf(event) }} aria-hidden="true"/>
          <span className="cal-agenda-time">{event.allDay ? t("calendar.allDay") : formatTimeRange(locale, shownTimes(event, zone).start, shownTimes(event, zone).end)}</span>
          <span className="cal-agenda-title">{eventTitle(t, event)}</span>
        </button>
      </li>)}</ul>
    </section>)}
  </div>;
}
