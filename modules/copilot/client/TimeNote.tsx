import { useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { Clock3 } from "@open-workspace/client-core/ui/icons";
import { pendingTime, type RunView, type TimeValue } from "@open-workspace/copilot-contracts";

/*
 * What a turn read of time (G8, GLB-051): the zone and the week rule its words were read in, each expression with the
 * value it became, and, for one people read two ways, the readings to choose from. A choice is said to Copilot as the
 * date written out, which settles the question on the server as typed words would; the page decides nothing itself.
 * Values are shown in the person's own format region, and never read back from what is shown.
 */

/** A reading as the person's format region writes it; the time of a time on a day in the zone the run read it in. */
function shown(value: TimeValue): string {
  const formats = displayFormats();
  const day = (date: string) => formats?.plainDate(date, { weekday: "short", year: "numeric", month: "short", day: "numeric" }) ?? date;
  if (value.kind === "date") return day(value.date);
  if (value.kind === "range") return `${day(value.start)} – ${day(value.end)}`;
  if (value.kind === "time") return formats?.plainTime(value.time) ?? value.time;
  return `${formats?.localDateTime(value.local, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) ?? value.local} (${value.timeZone})`;
}
/** What a choice says to Copilot: the day written out, which reads as exactly that reading. */
const said = (value: TimeValue) => value.kind === "date" ? value.date : value.kind === "range" ? value.start : value.kind === "dateTime" ? value.local.slice(0, 10) : value.time;

/** The name of a day of the week, Monday 1 to Sunday 7, in the interface's language. */
function weekdayName(day: number, locale: string) {
  // 2024-01-01 was a Monday.
  return new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, day)));
}

export function TimeNote({ run, onChoose }: { run: RunView; onChoose(text: string): void }) {
  const t = useT();
  const time = run.time;
  if (!time?.mentions.length) return null;
  const { frame } = time;
  const working = run.state === "running" || run.state === "waiting";
  const readings = <>
    <p className="cp-time-frame"><Clock3 size={16} aria-hidden="true"/>{t("copilot.time.frame", { zone: frame.timeZone, day: weekdayName(frame.week.firstDay, frame.language) })}</p>
    <ul className="cp-time-list">
      {time.mentions.map((mention) => <li key={`${mention.start}-${mention.end}`} data-state={mention.state}>
        {mention.value && !pendingTime(mention) && t("copilot.time.read", { words: mention.text, value: shown(mention.value) })}
        {mention.state === "unresolved" && t("copilot.time.needsMore", { words: mention.text })}
        {mention.state === "ambiguous" && <>
          <span>{t("copilot.time.which", { words: mention.text })}</span>
          <span className="cp-time-choices">
            {(mention.candidates ?? []).map((candidate) => <button key={JSON.stringify(candidate.value)} type="button" className="cp-chip"
              aria-label={t("copilot.time.choose", { value: shown(candidate.value) })} onClick={() => onChoose(said(candidate.value))}>{shown(candidate.value)}</button>)}
          </span>
          {!working && <span className="cp-time-hint">{t("copilot.time.nextTurn")}</span>}
        </>}
      </li>)}
    </ul>
  </>;
  return <div className="cp-time" role="group" aria-label={t("copilot.time.title")}>
    {run.state === "done" && time.mentions.length > 2
      ? <details><summary>{t("copilot.time.title")} ({time.mentions.length})</summary>{readings}</details>
      : readings}
  </div>;
}
