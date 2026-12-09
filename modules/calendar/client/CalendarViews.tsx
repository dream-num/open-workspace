import type { CSSProperties, MouseEvent } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import type { Instant, LocalDateTime, PlainDate, WeekDay } from "@open-workspace/core/localization";
import { parsePlainDate, plainDate } from "@open-workspace/intl/time";
import type { Occurrence } from "./api";
import { dateText, timeText } from "./format";
import { daysOf, inAllDayRow, monthDays, onDate, type AnchorRect } from "./layout";

/*
 * Year view (4x3 grid of 12 mini-months) and Schedule/Agenda view (chronological rows with date badges,
 * calendar color dots, time column and hover pill highlight), aligned with Google Calendar (docs/ui/calendar.md).
 */

function rectOf(event: MouseEvent<HTMLElement>): AnchorRect {
  const r = event.currentTarget.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

export function YearGrid({ date, today, firstDay, occurrences, toLocal, locale, onDay }: {
  date: PlainDate; today: PlainDate; firstDay: WeekDay; occurrences: Occurrence[];
  toLocal: (at: Instant) => LocalDateTime; locale: string; onDay: (day: PlainDate) => void;
}) {
  const { year } = parsePlainDate(date);
  const weekDays = daysOf({ view: "week", date: today }, firstDay);
  const eventDays = new Set<PlainDate>();
  for (const occ of occurrences) {
    if (occ.time.kind === "allDay") eventDays.add(occ.time.start);
    else eventDays.add(toLocal(occ.start).slice(0, 10) as PlainDate);
  }
  return <div className="cal-year" role="grid" aria-label={String(year)}>
    {Array.from({ length: 12 }, (_, idx) => {
      const month = idx + 1;
      const first = plainDate({ year, month, day: 1 });
      const cells = monthDays(first, firstDay);
      return <section key={month} className="cal-year-month" aria-label={dateText(first, locale, { month: "long", year: "numeric" })}>
        <h2>{dateText(first, locale, { month: "long" })}</h2>
        <div className="cal-mini-grid" role="rowgroup">
          <div role="row" className="cal-mini-row">
            {weekDays.map((day) => <span role="columnheader" key={day}>{dateText(day, locale, { weekday: "narrow" })}</span>)}
          </div>
          {Array.from({ length: cells.length / 7 }, (_, week) => (
            <div role="row" key={week} className="cal-mini-row">
              {cells.slice(week * 7, week * 7 + 7).map((day) => {
                const parsed = parsePlainDate(day);
                const outside = parsed.month !== month;
                const hasEvent = !outside && eventDays.has(day);
                return <button key={day} role="gridcell" type="button"
                  className={`${day === today ? "today" : ""} ${outside ? "outside" : ""} ${hasEvent ? "has-event" : ""}`}
                  aria-label={dateText(day, locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
                  aria-current={day === today ? "date" : undefined}
                  onClick={() => onDay(day)}>
                  {parsed.day}
                </button>;
              })}
            </div>
          ))}
        </div>
      </section>;
    })}
  </div>;
}

export function ScheduleView({ days, today, occurrences, toLocal, zone, locale, onDay, onOpen }: {
  days: PlainDate[]; today: PlainDate; occurrences: Occurrence[];
  toLocal: (at: Instant) => LocalDateTime; zone: string; locale: string;
  onDay: (day: PlainDate) => void;
  onOpen: (occurrence: Occurrence, anchor: AnchorRect) => void;
}) {
  const t = useT();
  const label = (occurrence: Occurrence) => occurrence.hidden ? t("calendar.busy") : occurrence.title || t("calendar.noTitle");
  const groups = days
    .map((day) => ({ day, items: onDate(occurrences, day, toLocal) }))
    .filter((group) => group.items.length > 0);

  if (groups.length === 0) {
    return <div className="cal-schedule-empty">
      <p className="cal-muted">{t("calendar.scheduleEmpty")}</p>
    </div>;
  }

  return <div className="cal-schedule" role="list" aria-label={t("calendar.view.schedule")}>
    {groups.map(({ day, items }) => {
      const parsed = parsePlainDate(day);
      const isToday = day === today;
      return <section key={day} className="cal-schedule-day" role="listitem">
        <div className={`cal-schedule-date ${isToday ? "today" : ""}`}>
          <button type="button" className="cal-schedule-num" aria-current={isToday ? "date" : undefined} onClick={() => onDay(day)}>{parsed.day}</button>
          <span className="cal-schedule-meta">
            {dateText(day, locale, { month: "short" })}, {dateText(day, locale, { weekday: "short" })}
          </span>
        </div>
        <div className="cal-schedule-items">
          {items.map((occ) => {
            const allDay = inAllDayRow(occ);
            const when = allDay ? t("calendar.allDay") : `${timeText(occ.start, zone, locale)} – ${timeText(occ.end, zone, locale)}`;
            return <button key={`${occ.id}/${day}`} type="button" className="cal-schedule-row"
              onClick={(ev) => onOpen(occ, rectOf(ev))}>
              <span className="cal-dot" style={{ "--event": occ.color } as CSSProperties} aria-hidden/>
              <span className="cal-schedule-time">{when}</span>
              <span className="cal-schedule-title">{label(occ)}</span>
              {occ.location && <span className="cal-schedule-loc">{occ.location}</span>}
            </button>;
          })}
        </div>
      </section>;
    })}
  </div>;
}
