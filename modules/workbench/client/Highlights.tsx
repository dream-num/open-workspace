import { useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats, displayNumber } from "@open-workspace/client-core/localization";
import { displayDate, formatWhen } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Plus } from "@open-workspace/client-core/ui/icons";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { calendarDays } from "@open-workspace/intl/time";
import { taskStates, type Activity, type TaskState, type WorkWindow } from "./activity";
import { approvalCount } from "./report";
import type { Results, Row } from "./sources";

export function Distribution({ data, range, selected, select, add }: {
  data: Results; range: WorkWindow; selected?: TaskState; select(state?: TaskState): void; add(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const groups = data.tasks?.distribution;
  const total = groups && taskStates.reduce((count, key) => count + groups[key].length, 0);
  const days = calendarDays(range.zone, range.now);
  const date = (day: string) => displayDate(days.start(day), locale, {
    month: "short", day: "numeric", year: day.slice(0, 4) === range.today.slice(0, 4) ? undefined : "numeric",
  });
  const start = range.days[0].date;
  const dates = start === range.dueThrough ? date(start) : date(start) + " – " + date(range.dueThrough);
  const title = t("workbench.distribution");
  return <section className="wb-distribution" aria-label={title}>
    <h2>{title}</h2>
    <small title={t("workbench.dueHint")}>{t("workbench.dueRange", { dates })}</small>
    {!groups ? data.tasks === null ? <p role="status">{t("workbench.unavailable")}</p> : <LoadingBar label={t("workbench.loading")}/> :
      !total ? <div className="wb-no-due">
        <p>{t("workbench.noDue")}</p>
        <button type="button" onClick={add}><Plus size={16}/>{t("workbench.addDated")}</button>
      </div> : <div className="wb-breakdown">
        <div className="wb-arc">
          <svg viewBox="0 0 200 102" aria-hidden="true">
            {taskStates.map((state, index) => {
              const offset = taskStates.slice(0, index).reduce((n, key) => n + groups[key].length, 0);
              return groups[state].length > 0 && <path key={state} className={"wb-state-" + state}
                d="M12 96 A88 88 0 0 1 188 96" fill="none" stroke="currentColor" strokeWidth="14"
                pathLength={total} strokeDasharray={groups[state].length + " " + total} strokeDashoffset={-offset}/>;
            })}
          </svg>
          <strong>{displayNumber(total)}</strong>
        </div>
        <div className="wb-legend">
          {taskStates.map(state => <button key={state} type="button" className={"wb-state-" + state}
            aria-pressed={selected === state} aria-controls="wb-pending" disabled={!groups[state].length}
            onClick={() => select(selected === state ? undefined : state)}>
            <strong>{displayNumber(groups[state].length)}</strong>{t(`workbench.state.${state}`)}
          </button>)}
        </div>
      </div>}
  </section>;
}

// Bucket the original timestamps. The activity feed can fold a later edit into a creation.
export function CreatedFiles({ personal, data, range }: {
  personal: Activity[]; data: Results; range: WorkWindow;
}) {
  const t = useT();
  const created = new Map<string, Activity>();
  for (const item of personal) {
    if (item.action === "created" && item.resource && item.at >= range.start && item.at < range.end) created.set(item.resource, item);
  }
  return <Counter range={range} label={t("workbench.createdFiles")} hint={t("workbench.filesCreatedHint")}
    rows={data.evidence && [...created.values()].sort((a, b) => b.at - a.at)}
    partial={data.evidence?.partial?.includes("drive")} kind="drive" href="#/files"/>;
}

export function ApprovedRequests({ data, range }: { data: Results; range: WorkWindow }) {
  const t = useT();
  return <Counter range={range} label={t("workbench.wonApprovals")} hint={t("workbench.approvedHint")}
    rows={data.approved && data.approved.rows} partial={data.approved?.truncated} kind="approved" href="#/approvals"/>;
}

function Counter({ range, rows, label, hint, partial, kind, href }: {
  range: WorkWindow; rows?: Row[] | null; label: string; hint: string; partial?: boolean; kind: "drive" | "approved"; href: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const starts = range.days.filter((day, i) => range.days.length <= 31 || !i || day.date.endsWith("-01"));
  const counts = starts.map(() => 0);
  let index = starts.length - 1;
  for (const row of rows ?? []) {
    while (index > 0 && row.at! < starts[index].start) index--;
    counts[index]++;
  }
  const max = Math.max(1, ...counts);
  const count = rows && (!partial || rows.length) ? approvalCount(rows.length, partial, displayFormats()) : "—";
  const status = rows === null ? t("workbench.unavailable") : !rows ? t("workbench.loading") : partial ? t("workbench.incomplete") : "";
  return <Popover open={open} onOpenChange={setOpen} triggerLabel={label + " · " + count}
    triggerClassName="wb-counter" className="wb-menu wb-count-menu"
    trigger={<span title={status || hint}>{label} <strong>{count}</strong></span>}>
    {!status && !!rows?.length && counts.length > 1 && <span className="wb-spark" aria-hidden>
      {counts.map((value, i) => <i key={starts[i].date} style={{ height: (value / max) * 100 + "%" }}
        title={displayDate(starts[i].start, locale, range.days.length > 31 ? { month: "long", year: "numeric" } : { dateStyle: "medium" }) + " · " + displayNumber(value)}/>)}
    </span>}
    {rows === undefined ? <LoadingBar label={t("workbench.loading")}/> : <p>{status || hint}</p>}
    <small>{displayDate(range.start, locale, { dateStyle: "short" })} – {displayDate(range.end - 1, locale, { dateStyle: "short" })}</small>
    {rows?.map(row => <a key={row.href} href={row.href}><bdi>{row.title}</bdi><small>{formatWhen(row.at!, locale)}</small></a>)}
    <a href={href}>{t(kind === "drive" ? "workbench.openDrive" : "workbench.feed.approvals")}</a>
  </Popover>;
}
