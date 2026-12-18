import { useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { EventStorageDays } from "@open-workspace/core/event";
import { addMonths } from "@open-workspace/intl/time";
import { earliestDate, rolling, validDates, workDates, type Period, type WorkWindow } from "./activity";

const main = ["today", "week", "month"] as const;
const extra = ["lastWeek", "lastMonth", "seven", "thirty", "ninety", "halfYear", "year"] as const;

export function PeriodControl({ value, range, select, days }: {
  value: Period; range: WorkWindow; days: EventStorageDays; select(period: Period): void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [from, setFrom] = useState("");
  const [through, setThrough] = useState("");
  const current = typeof value === "object" ? "custom" : extra.find(option => option === value) ?? "";
  const first = earliestDate(range.today, days);
  const formats = displayFormats();
  const month = range.today.slice(0, 8) + "01";
  const allowed = extra.filter(id => {
    if (id === "lastMonth") return addMonths(month, -1) >= first;
    return id === "lastWeek" || rolling[id] <= days;
  });
  const valid = validDates(from, through, range.today, days);
  const apply = (period: Period) => { setEditing(false); select(period); };
  return <div className="wb-dates">
    <div role="group" className="wb-period" aria-label={t("workbench.period")}>
      {main.map(period => <button type="button" key={period} disabled={period === "month" && month < first} aria-pressed={period === value}
        onClick={() => apply(period)}>{t(`workbench.period.${period}`)}</button>)}
      <SelectControl value={current} className={current ? "wb-chosen" : ""} aria-label={t("workbench.moreDates")}
        onChange={event => {
          const period = allowed.find(option => option === event.target.value);
          if (period) return apply(period);
          setFrom(range.days[0].date);
          setThrough(range.days[range.days.length - 1].date);
          setEditing(true);
        }}>
        <option value="" disabled>{t("workbench.more")}</option>
        {allowed.map(id => <option key={id} value={id}>{t(`workbench.period.${id}`)}</option>)}
        <option value="custom">{t("workbench.custom")}</option>
      </SelectControl>
    </div>
    {typeof value === "object" && !editing && <button type="button" onClick={() => {
      setFrom(value.from); setThrough(value.through); setEditing(true);
    }}>{workDates(value.from, value.through, formats)}</button>}
    {editing && <form className="wb-date-form" onSubmit={event => { event.preventDefault(); if (valid) apply({ from, through }); }}>
      <label>{t("workbench.from")}<input type="date" required value={from} min={first} max={range.today} onChange={e => setFrom(e.target.value)}/></label>
      <label>{t("workbench.through")}<input type="date" required value={through} min={first} max={range.today} onChange={e => setThrough(e.target.value)}/></label>
      <small role={valid ? undefined : "alert"}>{t(valid ? "workbench.dateLimit" : "workbench.dateError", {
        count: days, date: formats?.plainDate(first) ?? first,
      })}</small>
      <button type="button" onClick={() => setEditing(false)}>{t("workbench.cancel")}</button>
      <button type="submit" disabled={!valid}>{t("workbench.apply")}</button>
    </form>}
  </div>;
}
