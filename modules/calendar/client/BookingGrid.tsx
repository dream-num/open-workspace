import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import type { AppointmentSlot, PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { addDays } from "@open-workspace/intl/time";
import { appointmentTime, dateText, timeText } from "./format";
import { step, weekStart } from "./layout";

export const gridStart = (date: string) => weekStart(date.slice(0, 8) + "01", 7);

function columnCount() {
  const width = window.innerWidth;
  if (width < 600) return width < 340 ? 1 : 2;
  return Math.min(7, Math.max(2, Math.floor((width - 328) / 128)));
}

function Slots({ date, slots, zone, choose }: {
  date: string; slots: AppointmentSlot[]; zone: string; choose: (slot: AppointmentSlot) => void;
}) {
  const locale = useLocale();
  const labels = slots.map(slot => timeText(slot.start, zone, locale));
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  return <div className="cb-slots" role="group" aria-label={dateText(date, locale, { dateStyle: "full" })}>
    {!slots.length && <span aria-hidden>—</span>}
    {slots.map((slot, index) => {
      const label = labels[index];
      const full = appointmentTime(slot, zone, locale, true);
      return <button key={slot.start} title={full} aria-label={full} onClick={() => choose(slot)}>
        {repeated.has(label) ? appointmentTime(slot, zone, locale) : label.replace(/\s*([AP]M)$/, (_, suffix: string) => suffix.toLowerCase())}
      </button>;
    })}
  </div>;
}

export function BookingGrid({ date, today, zone, page, navigate, choose, search, searching, exhausted }: {
  date: string; today: string; zone: string; page?: PublicAppointmentPage;
  navigate: (date: string) => void; choose: (slot: AppointmentSlot) => void;
  search: (after: string) => void; searching: boolean; exhausted: boolean;
}) {
  const locale = useLocale(), t = useT();
  const [columns, setColumns] = useState(columnCount);
  useEffect(() => {
    const resize = () => setColumns(columnCount());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const selected = useRef<HTMLButtonElement>(null);
  const moving = useRef(false);
  useEffect(() => {
    if (moving.current) selected.current?.focus();
    moving.current = false;
  }, [date]);
  function moveFocus(event: KeyboardEvent<HTMLButtonElement>) {
    const forward = event.currentTarget.matches(":dir(rtl)") ? -1 : 1;
    let next: string;
    switch (event.key) {
      case "ArrowUp": next = addDays(date, -7); break;
      case "ArrowDown": next = addDays(date, 7); break;
      case "ArrowLeft": next = addDays(date, -forward); break;
      case "ArrowRight": next = addDays(date, forward); break;
      default: return;
    }
    event.preventDefault();
    moving.current = true;
    navigate(next);
  }
  const first = gridStart(date);
  const dates = Array.from({ length: 42 }, (_, index) => addDays(first, index));
  const available = new Set(page?.availableDates);
  const days = Array.from({ length: columns }, (_, index) => ({
    day: addDays(date, index), slots: (index ? page?.following?.[index - 1].slots : page?.slots) ?? [],
  }));
  const month = dateText(date, locale, { month: "long", year: "numeric" });
  const move = (by: 1 | -1) => navigate(step({ date, view: "month" }, by));
  return <div className="cb-picker" aria-busy={!page || searching}>
    <div className="cb-month">
      <div className="cb-month-controls">
        <strong aria-live="polite">{month}</strong>
        <button aria-label={t("calendar.previous.month")} onClick={() => move(-1)}><ChevronLeft size={16}/></button>
        <button aria-label={t("calendar.next.month")} onClick={() => move(1)}><ChevronRight size={16}/></button>
      </div>
      <table aria-label={month}><thead><tr>{dates.slice(0, 7).map(day =>
        <th scope="col" key={day} aria-label={dateText(day, locale, { weekday: "long" })}>{dateText(day, locale, { weekday: "narrow" })}</th>)}</tr></thead>
        <tbody>{[0, 7, 14, 21, 28, 35].map(offset => <tr key={offset}>{dates.slice(offset, offset + 7).map(day => {
          const label = dateText(day, locale, { dateStyle: "full" });
          return <td key={day}><button data-date={day} aria-pressed={date === day} tabIndex={date === day ? 0 : -1}
            ref={date === day ? selected : undefined} onKeyDown={moveFocus} aria-current={today === day ? "date" : undefined}
            className={page ? available.has(day) ? "available" : "unavailable" : undefined}
            aria-label={page && !available.has(day) ? t("calendar.booking.noDate", { date: label }) : label}
            onClick={() => navigate(day)}>{dateText(day, locale, { day: "numeric" })}</button></td>;
        })}</tr>)}</tbody>
      </table>
    </div>
    <div className="cb-week">
      <button className="cb-prev" aria-label={t("calendar.previous.day")} onClick={() => navigate(addDays(date, -columns))}><ChevronLeft size={20}/></button>
      <div className="cb-columns">
        {days.map(({ day, slots }) => <div key={day} className="cb-day">
          <h3 aria-current={day === today ? "date" : undefined}>
            <span>{dateText(day, locale, { weekday: day === today ? "narrow" : "short" })}</span>{dateText(day, locale, { day: "numeric" })}
          </h3>
          {page && <Slots date={day} slots={slots} zone={zone} choose={choose}/>}
        </div>)}
      </div>
      <button className="cb-next" aria-label={t("calendar.next.day")} onClick={() => navigate(addDays(date, columns))}><ChevronRight size={20}/></button>
      {!page || searching ? <LoadingBar label={t("calendar.booking.loading")}/> : !days.some(day => day.slots.length) &&
        <div className="cb-empty"><p role="status">{t(exhausted ? "calendar.booking.yearEmpty" : "calendar.booking.rangeEmpty")}</p>
          {!exhausted && <button onClick={() => search(addDays(date, columns))}>{t("calendar.booking.jump")}</button>}
        </div>}
    </div>
  </div>;
}
