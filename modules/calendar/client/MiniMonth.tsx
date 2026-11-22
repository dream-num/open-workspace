import { useEffect, useState } from "react";
import type { PlainDate, WeekDay } from "@open-workspace/core/localization";
import { addMonths } from "@open-workspace/intl/days";
import { ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import { formatDate } from "./format";
import { rangeOf } from "./time";

/**
 * The small month of the side column: its own arrows, today in a filled circle, the chosen day tinted, a click
 * moves the views to that day. Measured from Google Calendar: 215px wide, today a 24px circle of #0b57d0.
 */
export function MiniMonth({ t, locale, zone, firstDay, date, today, onDate }: {
  t: (id: string, params?: Record<string, string | number>) => string; locale: string; zone: string; firstDay: WeekDay; date: PlainDate; today: PlainDate; onDate: (date: PlainDate) => void;
}) {
  const [month, setMonth] = useState(`${date.slice(0, 7)}-01`);
  useEffect(() => setMonth(`${date.slice(0, 7)}-01`), [date]);
  const { days } = rangeOf("month", month, zone, firstDay);
  const weeks = Array.from({ length: days.length / 7 }, (_, index) => days.slice(index * 7, index * 7 + 7));
  return <section className="cal-mini" aria-label={t("calendar.miniMonth")}>
    <div className="cal-mini-head">
      <span>{formatDate(locale, month, { year: "numeric", month: "long" })}</span>
      <button type="button" className="cal-icon cal-small" aria-label={t("calendar.previousMonth")} title={t("calendar.previousMonth")} onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft size={20}/></button>
      <button type="button" className="cal-icon cal-small" aria-label={t("calendar.nextMonth")} title={t("calendar.nextMonth")} onClick={() => setMonth(addMonths(month, 1))}><ChevronRight size={20}/></button>
    </div>
    <table role="grid">
      <thead><tr>{weeks[0].map((day) => <th key={day} scope="col" abbr={formatDate(locale, day, { weekday: "long" })}>{formatDate(locale, day, { weekday: "narrow" })}</th>)}</tr></thead>
      <tbody>{weeks.map((week) => <tr key={week[0]}>{week.map((day) => <td key={day}>
        <button type="button" className={[day === today ? "today" : "", day === date ? "chosen" : "", day.slice(0, 7) !== month.slice(0, 7) ? "outside" : ""].join(" ")}
          aria-label={formatDate(locale, day, { dateStyle: "full" })} aria-current={day === today ? "date" : undefined} onClick={() => onDate(day)}>
          {formatDate(locale, day, { day: "numeric" })}
        </button>
      </td>)}</tr>)}</tbody>
    </table>
  </section>;
}
