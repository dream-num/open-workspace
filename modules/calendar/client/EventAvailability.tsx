import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import type { PlainDate, TimeZoneId, WeekDay } from "@open-workspace/core/localization";
import { addDays, createTimeService, localMilliseconds } from "@open-workspace/intl/time";
import { calendarApi, type BusyAnswer } from "./api";
import { dateText, datesText, hourText, offsetLabel } from "./format";
import { busyWallTimes, daysOf, snapMinutes, step } from "./layout";
import "./schedule-editor.css";

const time = createTimeService();
const hour = 48;
const at = (start: number, end: number) => ({ top: start * hour / 60, height: (end - start) * hour / 60 });
const minute = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
const clock = (value: number) => new Date(value * 60000).toISOString().slice(11, 16);

export interface EventSlot {
  date: PlainDate; endDate: PlainDate; startTime: string; endTime: string; allDay: boolean;
}

/** The sidebar and Find a time use the same viewer-authorized free/busy data. Browsing leaves the draft alone. */
export function EventAvailability({ slot, zone, calendar, guests, select }: {
  slot: EventSlot; zone: TimeZoneId; calendar: string; guests: { id: string; name?: string }[]; select(value: EventSlot): void;
}) {
  const t = useT(), locale = useLocale();
  const firstDay = (useLocalizationPreferences()?.context.firstDayOfWeek ?? 7) as WeekDay;
  const [view, setView] = useState<"day" | "week">("day");
  const [anchor, setAnchor] = useState(slot.date);
  const [answers, setAnswers] = useState<BusyAnswer[]>();
  const [range, setRange] = useState<{ day: PlainDate; start: number; end: number }>();
  const grid = useRef<HTMLDivElement>(null);
  const days = daysOf({ date: anchor, view }, firstDay);
  const today = time.today(zone);
  const from = time.dayBounds(days[0], zone).start, to = time.dayBounds(days[days.length - 1], zone).end;
  useEffect(() => { setAnchor(slot.date); }, [slot.date]);
  useEffect(() => {
    let live = true;
    setAnswers(undefined);
    const people = guests.map(guest => guest.id).filter(id => !id.startsWith("google-guest:"));
    // The capability accepts at most fifty people per request.
    async function load() {
      const rows = await calendarApi.freeBusy({ calendars: [calendar], people: people.slice(0, 50), from, to, timeZone: zone });
      for (let i = 50; live && i < people.length; i += 50) {
        rows.push(...await calendarApi.freeBusy({ people: people.slice(i, i + 50), from, to, timeZone: zone }));
      }
      if (live) setAnswers(rows);
    }
    void load().catch(() => { if (live) setAnswers([{ calendar, error: "unavailable" }]); });
    return () => { live = false; };
  }, [calendar, guests, from, to, zone]);
  const busy = useMemo(() => answers?.flatMap(answer => (answer.busy ?? []).flatMap(span =>
    busyWallTimes(time, zone, span.start, span.end).map(block => ({ ...block, person: answer.person })))) ?? [], [answers, zone]);
  const start = slot.allDay ? 540 : minute(slot.startTime) || 0;
  const end = slot.allDay ? 600 : minute(slot.endTime) || 0;
  const duration = slot.allDay ? 60 : end - start + (localMilliseconds(slot.endDate + "T00:00") - localMilliseconds(slot.date + "T00:00")) / 60000;
  useEffect(() => {
    const node = grid.current;
    if (!node) return;
    const top = start * hour / 60;
    if (top < node.scrollTop || top + hour > node.scrollTop + node.clientHeight - node.firstElementChild!.clientHeight) {
      node.scrollTop = Math.max(0, top - 5 * hour);
    }
  }, [start]);
  function choose(day: PlainDate, low: number, high: number) {
    select({ date: day, endDate: addDays(day, Math.floor(high / 1440)), startTime: clock(low), endTime: clock(high), allDay: false });
  }
  const move = (direction: -1 | 1) => setAnchor(step({ date: anchor, view }, direction));
  return <section className="cs-preview cal-availability" aria-label={t("calendar.findTime")}>
    <header>
      <Button variant="outlined" onClick={() => setAnchor(today)}>{t("calendar.today")}</Button>
      <IconButton icon={ChevronLeft} label={t(`calendar.previous.${view}`)} onClick={() => move(-1)}/>
      <IconButton icon={ChevronRight} label={t(`calendar.next.${view}`)} onClick={() => move(1)}/>
      <strong aria-live="polite">{datesText(days[0], days[days.length - 1], locale, { month: "long", day: "numeric", year: "numeric" })}</strong>
      <div className="cal-availability-views">
        {(["day", "week"] as const).map(key => <button type="button" key={key} className="cal-kind-tab" aria-pressed={view === key}
          onClick={() => setView(key)}>{t(`calendar.view.${key}`)}</button>)}
      </div>
    </header>
    <div className="cs-week" ref={grid} role="region" aria-label={t("calendar.timeGrid")} style={{ "--days": days.length } as CSSProperties}>
      <div className="cs-dates"><span>{offsetLabel(zone, new Date(from))}</span>
        {days.map(day => <div key={day} aria-current={day === today ? "date" : undefined}>
          {dateText(day, locale, { weekday: "short" })}<span>{Number(day.slice(-2))}</span>
          {slot.allDay && day >= slot.date && day <= slot.endDate && <small>{t("calendar.allDay")}</small>}
        </div>)}
      </div>
      <div className="cs-columns" style={{ height: hour * 24 }}>
        <div>{Array.from({ length: 23 }, (_, i) => <span key={i} style={{ top: (i + 1) * hour }}>{hourText(i + 1, locale)}</span>)}</div>
        {days.map(day => {
          const midnight = localMilliseconds(day + "T00:00");
          const low = range ? range.start : day === slot.date ? start : 0;
          const high = range ? range.end : day === slot.endDate ? end : 1440;
          const selected = range ? range.day === day : !slot.allDay && day >= slot.date && day <= slot.endDate;
          return <div key={day} className="cs-column" tabIndex={0} role="button" aria-label={t("calendar.chooseTime", { date: dateText(day, locale, { dateStyle: "full" }) })}
            onKeyDown={e => {
              if (e.key !== "Enter" && e.key !== " " && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const next = Math.max(0, Math.min(1425, start + (e.key === "ArrowDown" ? 15 : e.key === "ArrowUp" ? -15 : 0)));
              choose(day, next, next + Math.max(15, duration));
            }}
            onPointerDown={e => {
              if (e.button !== 0 || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              const origin = Math.min(1425, snapMinutes(e.clientY - e.currentTarget.getBoundingClientRect().top, hour));
              setRange({ day, start: origin, end: origin + Math.max(15, duration) });
            }}
            onPointerMove={e => {
              if (!range || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const current = snapMinutes(e.clientY - e.currentTarget.getBoundingClientRect().top, hour);
              setRange({ ...range, end: current === range.start ? range.start + Math.max(15, duration) : current });
            }}
            onPointerUp={e => {
              if (!range || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
              choose(day, Math.min(range.start, range.end), Math.max(range.start, range.end));
            }}
            onLostPointerCapture={() => setRange(undefined)}>
            {busy.map((span, index) => {
              const top = Math.max(0, (span.start - midnight) / 60000), bottom = Math.min(1440, (span.end - midnight) / 60000);
              const name = guests.find(g => g.id === span.person)?.name;
              return bottom > top && <div key={index} className="cal-busy" style={at(top, bottom)}>{name ? name + " · " : ""}{t("calendar.busy")}</div>;
            })}
            {selected && high !== low && <div className="cal-selected-time" style={at(Math.min(low, high), Math.min(1440, Math.max(low, high)))}/>}
          </div>;
        })}
      </div>
    </div>
    {answers?.some(row => row.error) && <footer role="status">{t("calendar.schedule.busyError")}</footer>}
  </section>;
}
