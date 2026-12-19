import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { translateParts, useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import type { ScheduleChange } from "@open-workspace/core/projects";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { createTimeService } from "@open-workspace/intl/time";

const clock = createTimeService();

export function ScheduleHistory({ changes }: { changes?: ScheduleChange[] }) {
  const t = useT(), locale = useLocale();
  if (!changes?.length) return null;
  const range = (span: string) => {
    const times = span.split(" – ").map(value => /(?:Z|[+-]\d\d:\d\d)$/.test(value)
      ? clock.toLocal(value, displayTimeZone()).slice(0, 16) : value.slice(0, 16));
    if (times.length === 2 && times[1].length > 10 && times[0].slice(0, 10) === times[1].slice(0, 10)) times[1] = times[1].slice(11);
    return times.join(" – ").replaceAll("T", " ");
  };
  const by = (change: ScheduleChange) => translateParts(change.fields.includes("created") ? "calendar.project.created"
    : change.fields.includes("done") ? "calendar.project.done"
    : change.fields.includes("reopened") ? "calendar.project.reopened"
    : change.from || change.to ? "calendar.project.moved" : "calendar.project.changed", {
      name: <PersonChip key={change.by} id={change.by} name={change.name} size={20}/>,
    });
  return <details className="cal-project-history">
    <summary>{by(changes[0])} · {t("calendar.project.history")} ({changes.length})</summary>
    <div>{changes.slice().reverse().map((item, index) => <p key={index}>
      {by(item)} · {displayDate(Date.parse(item.at), locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
      {item.from && <small>{range(item.from)}</small>}
      {item.to && <small>→ {range(item.to)}</small>}
    </p>)}</div>
  </details>;
}
