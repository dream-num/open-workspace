import { appById } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate, displayDateFormatter } from "@open-workspace/client-core/model";
import { ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import { onProjectDay, type projectMonth } from "./project-month";
import type { ProjectItem } from "./project-sources";
import "./project-month.css";

export function ProjectMonth({ month, items, deadline, offset, change }: {
  month: ReturnType<typeof projectMonth>; items: ProjectItem[]; deadline?: number; offset: number; change(value: number): void;
}) {
  const t = useT();
  const locale = useLocale();
  const { days } = month;
  const heading = displayDate(days[7].start, locale, { year: "numeric", month: "long" });
  const weekday = displayDateFormatter(locale, { weekday: "short" });
  const label = displayDateFormatter(locale, { dateStyle: "full" });
  const number = displayDateFormatter(locale, { day: "numeric" });
  const hour = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  const calendar = appById("calendar");
  return <>
    <div className="psect-tools">
      <button type="button" onClick={() => change(0)}>{t("projects.month.today")}</button>
      <button type="button" aria-label={t("projects.month.previous")} onClick={() => change(offset - 1)}><ChevronLeft size={18} aria-hidden/></button>
      <button type="button" aria-label={t("projects.month.next")} onClick={() => change(offset + 1)}><ChevronRight size={18} aria-hidden/></button>
      <strong aria-live="polite">{heading}</strong>
    </div>
    <div className="psect-month">
      <table aria-label={heading}>
        <thead><tr>{days.slice(0, 7).map(day => <th key={day.date} scope="col">{weekday(day.start)}</th>)}</tr></thead>
        <tbody>{Array.from({ length: days.length / 7 }, (_, week) => <tr key={week}>
          {days.slice(week * 7, week * 7 + 7).map(day => {
            const current = day.date === month.today;
            const date = <time dateTime={day.date} aria-current={current ? "date" : undefined}>{number(day.start)}</time>;
            return <td key={day.date} className={day.date.slice(0, 7) === month.month.slice(0, 7) ? "" : "outside"}>
              <div className="psect-month-date">
                {calendar ? <a aria-label={label(day.start)} href={"#/calendar/day/" + day.date}>{date}</a> : date}
              </div>
              <div className="psect-month-items">
                {deadline !== undefined && onProjectDay({ start: deadline }, day) &&
                  <span className="psect-month-deadline">{t("projects.detail.deadline")}</span>}
                {items.filter(item => onProjectDay(item, day)).map(item => {
                  const title = item.title || t(`projects.panel.kind.${item.kind}`);
                  const clock = !item.allDay && item.start! >= day.start ? hour(item.start!) : undefined;
                  const text = clock ? t("projects.month.timed", { time: clock, title }) : title;
                  return <a key={item.kind + "/" + item.id + "/" + item.start} href={item.href} title={text}
                    data-kind={item.kind} className={item.status === "done" ? "is-done" : undefined}>{text}</a>;
                })}
              </div>
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}
