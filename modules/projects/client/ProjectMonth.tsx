import { useId, useMemo, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber } from "@open-workspace/client-core/localization";
import { displayDateFormatter } from "@open-workspace/client-core/model";
import { Modal } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import { monthLanes, onProjectDay, type ProjectMonthGrid } from "./project-month";
import type { ProjectItem } from "./project-sources";
import "./project-month.css";

export function ProjectMonth({ month, items, deadline }: {
  month: ProjectMonthGrid; items: ProjectItem[]; deadline?: number;
}) {
  const t = useT();
  const locale = useLocale();
  const { days } = month;
  const [open, setOpen] = useState<number>();
  const dialog = useId();
  const weekday = displayDateFormatter(locale, { weekday: "short" });
  const label = displayDateFormatter(locale, { dateStyle: "full" });
  const hour = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  const calendar = appById("calendar");
  const lanes = days.length === 42 ? 2 : 3;
  const { weeks, dates } = useMemo(() => monthLanes(items, days, lanes), [days, items, lanes]);

  function entry(item: ProjectItem, index: number, segment?: typeof weeks[number]["bars"][number]) {
    const title = item.title || t(`projects.panel.kind.${item.kind}`);
    const clock = !item.allDay && item.start! >= days[index].start ? hour(item.start!) : undefined;
    const text = clock ? t("projects.month.timed", { time: clock, title }) : title;
    return <a key={item.kind + "/" + item.id + "/" + item.start} href={item.href} title={text}
      data-continued={segment?.continued} data-continues={segment?.continues}
      style={segment && { gridColumn: (segment.first % 7 + 1) + " / span " + (segment.last - segment.first + 1), gridRow: segment.lane + 1 }}
      data-kind={item.kind} data-state={stateOf(item)} dir="auto">{text}</a>;
  }
  return <>
    <div className="psect-month">
      <div className="pm-weekdays">{days.slice(0, 7).map(day => <span key={day.date}>{weekday(day.start)}</span>)}</div>
      {weeks.map((week, n) => <div className="pm-week" key={n} data-lanes={lanes}>
        {days.slice(n * 7, n * 7 + 7).map((day, column) => {
          const index = n * 7 + column;
          const date = <time dateTime={day.date} aria-current={day.date === month.today ? "date" : undefined}>{displayNumber(Number(day.date.slice(-2)))}</time>;
          const { entries, hidden } = dates[index];
          const due = deadline !== undefined && onProjectDay({ start: deadline }, day);
          return <div key={day.date} className={day.date.slice(0, 7) === month.month.slice(0, 7) ? "" : "outside"}>
            <div className="psect-month-date">
              {calendar ? <a aria-label={label(day.start)} href={"#/calendar/day/" + day.date}>{date}</a> : date}
              {due && <span className="psect-month-deadline" title={t("projects.detail.deadline")}>{t("projects.detail.deadline")}</span>}
            </div>
            {hidden > 0 && <button type="button" className="pm-more" onClick={() => setOpen(index)}>
              {t("projects.plan.more", { count: hidden })}</button>}
            {!!entries.length && <button type="button" className="pm-compact" onClick={() => setOpen(index)}
              aria-label={t("projects.plan.dateItems", { date: label(day.start) })}>{entries.length}</button>}
          </div>;
        })}
        <div className="psect-month-items pm-bars">{week.bars.map(bar => entry(bar.item, bar.first, bar))}</div>
      </div>)}
    </div>
    {open !== undefined && days[open] && <Modal className="psect-dialog" labelledBy={dialog} onClose={() => setOpen(undefined)}>
      <div className="psect-header">
        <h2 id={dialog}>{t("projects.plan.dateItems", { date: label(days[open].start) })}</h2>
        <button type="button" aria-label={t("projects.panel.close")} onClick={() => setOpen(undefined)}><X size={18}/></button>
      </div>
      <div className="psect-month-items pm-details">{dates[open].entries.map(item => entry(item, open))}</div>
    </Modal>}
  </>;
}

export function stateOf(item: ProjectItem) {
  if (item.kind !== "task") return "event";
  if (item.status === "done") return "done";
  if (item.overdue || (item.due !== undefined && item.end !== undefined && item.end > item.due + 1)) return "late";
  return "planned";
}
