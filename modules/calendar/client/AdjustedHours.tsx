import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { ChevronLeft, ChevronRight, Minus, Plus, X } from "@open-workspace/client-core/ui/icons";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import type { BookingAdjustment, BookingPeriod, BookingWindow } from "@open-workspace/calendar-contracts/booking";
import type { WeekDay } from "@open-workspace/core/localization";
import { addDays, weekDayOf } from "@open-workspace/intl/time";
import { dateText } from "./format";
import { step, weekStart } from "./layout";

export const workday = { startMinute: 540, endMinute: 1020 };
const clock = (minute: number) => new Date(minute * 60000).toISOString().slice(11, 16);

export function additionalPeriod(rows: BookingPeriod[]) {
  if (!rows.length) return workday;
  // Prefer the hour after a break. A day ending at midnight may still have earlier gaps.
  const ordered = [...rows].sort((a, b) => a.startMinute - b.startMinute);
  const end = ordered.at(-1)!.endMinute;
  if (end <= 1380) {
    const startMinute = Math.min(end + 60, 1380);
    return { startMinute, endMinute: startMinute + 60 };
  }
  let start = 0;
  for (const row of ordered) {
    if (row.startMinute > start) {
      const startMinute = Math.max(start, Math.min(workday.startMinute, row.startMinute - 60));
      return { startMinute, endMinute: Math.min(row.startMinute, startMinute + 60) };
    }
    start = Math.max(start, row.endMinute);
  }
  if (start < 1440) return { startMinute: start, endMinute: 1440 };
}

export function PeriodFields({ row, change }: { row: BookingPeriod; change: (row: BookingPeriod) => void }) {
  const t = useT();
  const field = (start: boolean) => {
    const name = start ? "startMinute" : "endMinute";
    return <TextField aria-label={t(start ? "calendar.schedule.from" : "calendar.schedule.until")} type="time" required
      value={Number.isFinite(row[name]) ? clock(row[name]) : ""} onChange={event => {
        const value = event.target.valueAsNumber / 60000;
        change({ ...row, [name]: !start && value === 0 ? 1440 : value });
      }}/>;
  };
  return <>{field(true)}<span aria-hidden>–</span>{field(false)}</>;
}

function DatePicker({ date, firstDay, exclude, pick, close }: {
  date: string; firstDay: WeekDay; exclude: string[]; pick: (date: string) => void; close: () => void;
}) {
  const t = useT(), locale = useLocale();
  const [cursor, setCursor] = useState(date);
  const start = weekStart(cursor.slice(0, 8) + "01", firstDay);
  const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (e: PointerEvent) => { if (!grid.current?.contains(e.target as Node)) close(); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [close]);
  useEffect(() => {
    const target = grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]');
    target?.focus({ preventScroll: true });
    grid.current?.scrollIntoView({ block: "nearest" });
  }, [cursor]);
  return <div ref={grid} className="cs-picker" role="group" aria-label={t("calendar.schedule.adjusted")} onKeyDown={event => {
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: 7, ArrowUp: -7 };
    if (event.key === "Escape" || steps[event.key]) {
      event.preventDefault(); event.stopPropagation();
      if (event.key === "Escape") close();
      else setCursor(addDays(cursor, steps[event.key]));
    }
  }}>
    <div><strong aria-live="polite">{dateText(cursor, locale, { month: "long", year: "numeric" })}</strong>
      <IconButton icon={ChevronLeft} size="sm" label={t("calendar.previous.month")} onClick={() => setCursor(step({ date: cursor, view: "month" }, -1))}/>
      <IconButton icon={ChevronRight} size="sm" label={t("calendar.next.month")} onClick={() => setCursor(step({ date: cursor, view: "month" }, 1))}/>
    </div>
    {days.slice(0, 7).map(day => <span key={weekDayOf(day)}>{dateText(day, locale, { weekday: "narrow" })}</span>)}
    {days.map(day => <Button key={day} size="sm" tabIndex={day === cursor ? 0 : -1} aria-disabled={exclude.includes(day)}
      aria-label={dateText(day, locale, { dateStyle: "full" })} data-date={day} aria-pressed={day === date}
      className={day.slice(0, 7) !== cursor.slice(0, 7) ? "cs-outside" : ""} onClick={() => { if (!exclude.includes(day)) pick(day); }}>
      {dateText(day, locale, { day: "numeric" })}
    </Button>)}
  </div>;
}

export function AdjustedHours({ date, firstDay, windows, rows, change }: {
  date: string; firstDay: WeekDay; windows: BookingWindow[]; rows: BookingAdjustment[];
  change: (rows: BookingAdjustment[], focus?: string) => void;
}) {
  const t = useT(), locale = useLocale();
  const [editing, setEditing] = useState<string>();
  const trigger = useRef<HTMLElement | null>(null);
  const close = () => { setEditing(undefined); trigger.current?.focus({ preventScroll: true }); };
  function picker(id: string) {
    return editing === id && <DatePicker date={id || date} firstDay={firstDay} close={close} exclude={rows.map(row => row.date).filter(d => d !== id)}
      pick={day => {
        const periods = rows.find(row => row.date === id)?.periods ?? windows.filter(w => w.weekday === weekDayOf(day))
          .map(({ startMinute, endMinute }) => ({ startMinute, endMinute }));
        close();
        change([...rows.filter(row => row.date !== id), { date: day, periods }].sort((a, b) => a.date.localeCompare(b.date)), day);
      }}/>;
  }
  return <div className="cs-adjustments">
    {rows.map(row => {
      const update = (periods: BookingPeriod[]) => change(rows.map(item => item === row ? { ...row, periods } : item), row.date);
      const extra = additionalPeriod(row.periods);
      const add = <IconButton icon={Plus} label={t("calendar.schedule.addPeriod")} size="sm" disabled={!extra}
        onClick={() => { if (extra) update([...row.periods, extra]); }}/>;
      return <div key={row.date} className="cs-adjustment" role="group" aria-label={dateText(row.date, locale, { dateStyle: "full" })}>
        <div><Button className="cs-date" onClick={e => { trigger.current = e.currentTarget; setEditing(row.date); }}>
          {dateText(row.date, locale, { dateStyle: "medium" })}</Button>{picker(row.date)}</div>
        <div>{!row.periods.length && <div className="cs-period"><span>{t("calendar.schedule.unavailable")}</span>{add}</div>}
          {row.periods.map((period, i) => <div className="cs-period" key={i}>
            <PeriodFields row={period} change={next => update(row.periods.map(p => p === period ? next : p))}/>
            <IconButton icon={Minus} size="sm" label={t("calendar.schedule.removePeriod")} onClick={() => update(row.periods.filter(p => p !== period))}/>
            {i === row.periods.length - 1 && add}
          </div>)}</div>
        <IconButton icon={X} size="sm" label={t("calendar.schedule.restoreHours")} onClick={() => change(rows.filter(item => item !== row), row.date)}/>
      </div>;
    })}
    <Button variant="outlined" aria-expanded={editing === ""} disabled={rows.length >= 366}
      onClick={e => { trigger.current = e.currentTarget; setEditing(""); }}>{t("calendar.schedule.adjustDate")}</Button>
    {picker("")}
  </div>;
}
