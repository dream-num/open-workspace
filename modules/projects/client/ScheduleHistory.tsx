import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { displayDate, displayDateTime } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { APPROVAL_REQUEST_RESOURCE, type ApprovalRequestDetail } from "@open-workspace/core/approvals";
import type { FactHistoryResult } from "@open-workspace/core/knowledge";
import type { ProjectRecord } from "@open-workspace/core/projects";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { calendarDays } from "@open-workspace/intl/time";
import { projectApi } from "./project-api";
import { eventDate, type ProjectItem, type ProjectRow } from "./project-sources";
import { scheduleAt, scheduleEntries, scheduleKey, type Entry } from "./schedule-history";

type Moment = { at: number; title: string };
type Event = { item: ProjectItem; linkedAt: number };
type History = { entries: Entry[]; version: number };

function visibleEvents(rows: ProjectRow[]) {
  const events = new Map<string, Event>();
  for (const row of rows) {
    if (!row.item) continue;
    const linkedAt = Date.parse(row.binding.addedAt);
    for (const item of row.occurrences ?? [row.item]) {
      if (item.kind !== "event") continue;
      const prior = events.get(item.id);
      if (!prior || linkedAt < prior.linkedAt) events.set(item.id, { item, linkedAt });
    }
  }
  return Array.from(events.values());
}

async function milestones(goal: ProjectRecord, signal: AbortSignal): Promise<Moment[]> {
  const moments: Moment[] = [];
  if (goal.reportsCount) {
    const result = await projectApi.listReports(goal.id).catch(() => undefined);
    for (const report of result?.reports ?? []) moments.push({ at: Date.parse(report.createdAt), title: report.title });
  }
  for (const { resource } of goal.bindings) {
    if (signal.aborted) return [];
    if (resource.type !== APPROVAL_REQUEST_RESOURCE) continue;
    const request = await callCapability<ApprovalRequestDetail>("approvals.request.get", { id: resource.id }, { signal }).catch(() => undefined);
    if (request) moments.push({ at: request.createdAt, title: request.title });
  }
  return moments.sort((a, b) => b.at - a.at);
}

async function history(goal: ProjectRecord, id: string, signal: AbortSignal): Promise<History | null> {
  const { versions } = await callCapability<FactHistoryResult>("knowledge.fact.history", { factKey: scheduleKey(id) }, { signal });
  const entries = scheduleEntries(versions, goal.workspaceId, id);
  if (!entries.length) return null;
  const current = await callCapability<{ id: string; hidden?: boolean; version: number }>("calendar.event.get", { event: id }, { signal });
  return !current.hidden && current.id === id && current.version ? { entries, version: current.version } : null;
}

function TimeRange({ value }: { value: EventTime }) {
  const t = useT();
  const locale = useLocale();
  const start = eventDate(value, "start"), end = eventDate(value, "end");
  if (start === undefined || end === undefined) return <>{t("projects.schedule.unknown")}</>;
  if (value.kind === "allDay") {
    const day = (at: number) => displayDate(at, locale, { dateStyle: "medium" });
    const from = day(start), to = day(end - 1);
    return <>{from === to ? from : t("projects.panel.range", { from, to })}</>;
  }
  return <>{t("projects.panel.range", { from: displayDateTime(start, locale), to: displayDateTime(end, locale) })}</>;
}

function RecordedPlan({ entry }: { entry: Entry }) {
  const t = useT();
  const locale = useLocale();
  const { schedule } = entry;
  return <span>
    <TimeRange value={schedule.time}/>
    {schedule.recurrence && <small>{t("projects.schedule.repeats", { rule: schedule.recurrence })}</small>}
    {schedule.overrides?.map(change => <small key={change.recurrenceId}>
      {change.recurrenceId} · {change.time && !change.cancelled ? <TimeRange value={change.time}/> : t("projects.schedule.skipped")}
    </small>)}
    <small>{t("projects.schedule.recorded", { at: displayDateTime(entry.recordedAt, locale) })}</small>
  </span>;
}

function Inspector({ goal, events }: { goal: ProjectRecord; events: Event[] }) {
  const t = useT();
  const locale = useLocale();
  const days = calendarDays(displayTimeZone());
  const [id, setId] = useState("");
  const [date, setDate] = useState("");
  const [moment, setMoment] = useState<number>();
  const [points, setPoints] = useState<Moment[]>([]);
  const [result, setResult] = useState<History | null>();
  const { item, linkedAt } = events.find(event => event.item.id === id) ?? events[0];
  useEffect(() => {
    const controller = new AbortController();
    setPoints([]);
    void milestones(goal, controller.signal).then(list => { if (!controller.signal.aborted) setPoints(list); });
    return () => controller.abort();
  }, [goal]);
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    void history(goal, item.id, controller.signal).catch(() => null).then(found => {
      if (!controller.signal.aborted) setResult(found);
    });
    return () => controller.abort();
  }, [goal, item, date, moment]);
  const at = moment ?? (date ? days.bounds(date)?.end : undefined);
  const cutoff = moment ?? (at !== undefined ? at - 1 : undefined);
  const then = result && cutoff !== undefined && cutoff >= linkedAt ? scheduleAt(result.entries, cutoff, result.version) : undefined;
  const changes = result?.entries.filter((entry, index, entries) =>
    (entry.supersededAt === null || entry.supersededAt > linkedAt) &&
    (index === 0 || entries[index - 1].recordedAt < linkedAt || JSON.stringify(entry.schedule) !== JSON.stringify(entries[index - 1].schedule)));
  return <div className="psect-stack">
    <p>{t("projects.schedule.scope")}</p>
    <label>{t("projects.panel.kind.event")}
      <SelectControl value={item.id} onChange={event => { setId(event.target.value); setResult(undefined); }}>
        {events.map(({ item }) => <option key={item.id} value={item.id}>
          {item.title || t("projects.panel.kind.event")}{item.start !== undefined && " · " + displayDateTime(item.start, locale)}
        </option>)}
      </SelectControl>
    </label>
    <div className="psect-tools">
      <label>{t("projects.schedule.day")}
        <input type="date" value={date} max={days.today} onChange={event => { setMoment(undefined); setDate(event.target.value); }}/>
      </label>
      {!!points.length && <label>{t("projects.schedule.moment")}
        <SelectControl value={moment ?? ""} onChange={event => { setDate(""); setMoment(event.target.value ? Number(event.target.value) : undefined); }}>
          <option value="">{t("projects.schedule.all")}</option>
          {points.map((point, index) => <option key={index} value={point.at}>{point.title} · {displayDateTime(point.at, locale)}</option>)}
        </SelectControl>
      </label>}
      {(date || moment !== undefined) && <button type="button" onClick={() => { setDate(""); setMoment(undefined); }}>{t("projects.schedule.all")}</button>}
    </div>
    {result === undefined ? <LoadingBar label={t("projects.panel.loading")}/>
      : !result ? <p>{t("projects.schedule.unavailable")}</p>
      : date || moment !== undefined
      ? then ? <div className="psect-row"><RecordedPlan entry={then}/></div> : <p>{t("projects.schedule.unknown")}</p>
      : <>
        {result.entries.at(-1)?.revision !== result.version && <p>{t("projects.schedule.partial")}</p>}
        <ul className="psect-list">{changes?.reverse().map(entry => <li className="psect-row" key={entry.revision}><RecordedPlan entry={entry}/></li>)}</ul>
      </>}
  </div>;
}

export function ScheduleHistory({ goal, rows }: { goal: ProjectRecord; rows: ProjectRow[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const events = visibleEvents(rows);
  if (!events.length) return null;
  return <section className="psect-plan">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{t("projects.schedule.history")}</button>
    {open && <Inspector goal={goal} events={events}/>}
  </section>;
}
