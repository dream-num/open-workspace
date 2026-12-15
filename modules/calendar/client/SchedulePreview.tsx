import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { ArrowLeft, CalendarDays, ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import type { BookingAdjustment, BookingWindow } from "@open-workspace/calendar-contracts/booking";
import type { PlainDate, WeekDay } from "@open-workspace/core/localization";
import { addDays, createTimeService, localMilliseconds, weekDayOf } from "@open-workspace/intl/time";
import { calendarApi, type BusyAnswer } from "./api";
import { dateText, datesText, hourText, offsetLabel, wallClockText } from "./format";
import { busyWallTimes, daysOf } from "./layout";

const time = createTimeService();
const hour = 48;
const clock = (minutes: number) => new Date(minutes * 60000).toISOString().slice(11, 16);
const position = (start: number, end: number) => ({ top: start * hour / 60, height: (end - start) * hour / 60 });

/** Preview the draft's weekly hours, including days outside the public booking horizon.
 * Only free/busy is needed here. The booking server applies lead time, daily limits and buffers. */
export function SchedulePreview({ anchor, setAnchor, adjustments, firstDay, zone, calendar, windows, duration, expanded, onBack }: {
  anchor: PlainDate; setAnchor: (date: PlainDate) => void; adjustments: BookingAdjustment[];
  firstDay: WeekDay; zone: string; calendar: string; windows: BookingWindow[]; duration: number; expanded: boolean; onBack: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const days = daysOf({ view: "week", date: anchor }, firstDay);
  const today = time.today(zone);
  const from = time.dayBounds(days[0], zone).start, to = time.dayBounds(days[6], zone).end;
  const [answer, setAnswer] = useState<BusyAnswer>();
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    setAnswer(undefined);
    void calendarApi.freeBusy({ calendars: [calendar], from, to, timeZone: zone }).then(
      rows => { if (active) setAnswer(rows[0] ?? { calendar, error: "unavailable" }); },
      () => { if (active) setAnswer({ calendar, error: "unavailable" }); });
    return () => { active = false; };
  }, [calendar, from, to, zone]);
  const periods = days.map(day => adjustments.find(row => row.date === day)?.periods ?? windows.filter(row => row.weekday === weekDayOf(day)));
  const earliest = Math.min(9 * 60, ...periods.flat().map(row => row.startMinute).filter(Number.isFinite));
  useEffect(() => {
    if (grid.current) grid.current.scrollTop = Math.max(0, earliest / 60 - 2.5) * hour;
  }, [earliest, expanded]);
  const busy = useMemo(() => (answer?.busy ?? []).flatMap(row =>
    busyWallTimes(time, zone, row.start, row.end)), [answer, zone]);
  return <section className="cs-preview" aria-label={t("calendar.schedule.preview")}>
    <header>
      <IconButton className="cs-preview-toggle" icon={ArrowLeft} label={t("calendar.schedule.back")} onClick={onBack}/>
      <Button variant="outlined" onClick={() => setAnchor(today)}>{t("calendar.today")}</Button>
      <IconButton icon={ChevronLeft} label={t("calendar.previous.week")} onClick={() => setAnchor(addDays(anchor, -7))}/>
      <IconButton icon={ChevronRight} label={t("calendar.next.week")} onClick={() => setAnchor(addDays(anchor, 7))}/>
      <strong aria-live="polite">{datesText(days[0], days[6], locale, { month: "long", year: "numeric" })}</strong>
    </header>
    <div className="cs-week" ref={grid} tabIndex={0} role="region" aria-label={t("calendar.timeGrid")}>
      <div className="cs-dates"><span>{offsetLabel(zone, new Date(from))}</span>{days.map(day => <div key={day} aria-current={day === today ? "date" : undefined}>
        {dateText(day, locale, { weekday: "short" })}<span>{dateText(day, locale, { day: "numeric" })}</span>
      </div>)}</div>
      <div className="cs-columns" style={{ height: hour * 24 }}>
        <div>{Array.from({ length: 23 }, (_, i) => <span key={i} style={{ top: (i + 1) * hour }}>{hourText(i + 1, locale)}</span>)}</div>
        {days.map((day, index) => {
          const midnight = localMilliseconds(day + "T00:00:00");
          return <div key={day} className="cs-column" aria-label={dateText(day, locale, { dateStyle: "full" })} role="group">
            {periods[index].filter(row => row.endMinute > row.startMinute).map(({ startMinute, endMinute }, index) => {
              const label = wallClockText(clock(startMinute), locale) + " – " + wallClockText(clock(endMinute), locale);
              const count = duration > 0 ? Math.floor((endMinute - startMinute) / duration) : 0;
              return <div key={index} className="cs-band" title={label} role="img" aria-label={label} style={position(startMinute, endMinute)}>
                {count > 0 && <div style={{ height: count * duration * hour / 60, backgroundSize: "100% " + Math.max(2, duration * hour / 60) + "px" }}/>}
                <CalendarDays size={15} aria-hidden/>
              </div>;
            })}
            {busy.map(({ start, end }, index) => {
              const top = Math.max(0, (start - midnight) / 60000), bottom = Math.min(1440, (end - midnight) / 60000);
              return bottom > top && <div key={index} className="cs-busy cal-busy" style={position(top, bottom)}>{t("calendar.busy")}</div>;
            })}
          </div>;
        })}
      </div>
    </div>
    <footer>{zone} · {t("calendar.schedule.previewHint")} {answer?.error && <span role="status">{t("calendar.schedule.busyError")}</span>}</footer>
  </section>;
}
