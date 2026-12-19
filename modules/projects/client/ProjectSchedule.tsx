import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PlanControls } from "./ProjectPlan";
import { useProjectMeetings } from "./ProjectComposer";
import { hasRoom, useScheduleSurface } from "./ProjectMeetings";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { errorText } from "@open-workspace/client-core/shell";
import { DISCUSSION_EVENT, type ProjectMilestone, type ProjectRecord, type ScheduleChange } from "@open-workspace/core/projects";
import { projectApi } from "./project-api";
import { invalidExtras, saveExtras, TaskExtras, taskExtras } from "./TaskExtras";
import { shiftBlock, type DragPart } from "./task-schedule";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { translateParts, useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber, displayTimeZone } from "@open-workspace/client-core/localization";
import { displayDate, displayDateFormatter } from "@open-workspace/client-core/model";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Video, CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, ListChecks, Maximize, Minimize, Search, ZoomIn, ZoomOut } from "@open-workspace/client-core/ui/icons";
import { addDays, addLocal, calendarDays, createTimeService, daysBetween, instant, localMilliseconds, weekDayOf } from "@open-workspace/intl/time";
import { ProjectMonth, stateOf } from "./ProjectMonth";
import { scheduleSpan, type ProjectMonthGrid } from "./project-month";
import { task, type Task, scheduledItems, type ProjectItem, type ProjectRow } from "./project-sources";

async function moveTask(item: ProjectItem, days: number, part: DragPart) {
  const block = shiftBlock(item, days, part, displayTimeZone());
  if (!block) return false;
  const saved = await callCapability<Task>("due" in block ? "todos.item.update" : "todos.item.schedule", {
    item: item.id, expectedVersion: item.version, ...block,
  });
  return task(saved);
}

const rowHeight = 46;
const columnWidths = [26, 36, 55, 86];

type ScheduleProps = {
  goal: ProjectRecord;
  reload(): void;
  saved(item: ProjectItem): void;
  create?(first: string, last: string): void;
};
type Drag = { baseline: boolean; id: string; pointer: number; x: number; scale: number; days: number; part: DragPart };

function Gantt({ track, mark: openMark, compare, reload, items, month, zoom, deadline, focusToday, searching, goal, saved, create, adjust }: ScheduleProps & {
  track: boolean; mark?(item: ProjectMilestone): void; compare: boolean; adjust(item: ProjectItem): void;
  items: ProjectItem[]; month: ProjectMonthGrid; zoom: number; deadline?: number; focusToday: number; searching: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const { days } = month;
  const view = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState({ start: 0, end: 22, width: 0 });
  const weekday = displayDateFormatter(locale, { weekday: "narrow" });
  const date = displayDateFormatter(locale, { month: "short", day: "numeric" });
  const detailed = displayDateFormatter(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const length = days.length;
  const today = daysBetween(days[0].date, month.today);
  const target = deadline === undefined ? undefined : scheduleSpan({ start: deadline }, days);
  const width = columnWidths[zoom];
  const [drag, setDrag] = useState<Drag>();
  const [range, setRange] = useState<{ first: number; last: number }>();
  const picking = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [issue, setIssue] = useState("");
  const moved = useRef(false);
  const centered = useRef("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function drop(item: ProjectItem, active: Drag) {
    if (!Number.isFinite(active.days) || !active.days) return;
    moved.current = true;
    setSaving(true);
    setIssue("");
    setNotice("");
    try {
      if (active.baseline) {
        const extras = taskExtras(goal.plan, item.id);
        if (active.part !== "end") extras.start = addDays(extras.start, active.days);
        if (active.part !== "start") extras.end = addDays(extras.end, active.days);
        if (invalidExtras(extras)) { setIssue(t("projects.plan.rangeError")); return; }
        await saveExtras(goal, item.id, extras);
        setNotice(t("projects.plan.saved"));
        reload();
        return;
      }
      const updated = await moveTask(item, active.days, active.part);
      if (!updated) {
        setIssue(t("projects.plan.rangeError"));
        return;
      }
      setNotice(t("projects.plan.saved"));
      saved(updated);
    } catch (reason) { setIssue(errorText(reason)); }
    finally { setSaving(false); }
  }
  const [group, setGroup] = useState<number>();
  const agenda = useMemo(() => {
    const buckets = new Map<number, ProjectItem[]>();
    const linked = new Map<string, Set<string>>();
    const pins = new Map<string, Map<number, ProjectItem>>();
    for (const link of goal.plan?.discussions ?? []) {
      if (link.type !== DISCUSSION_EVENT) continue;
      const tasks = linked.get(link.id) ?? new Set();
      linked.set(link.id, tasks.add(link.taskId));
    }
    for (const item of items) {
      if (item.kind !== "event") continue;
      const day = scheduleSpan(item, days)?.first;
      if (day === undefined) continue;
      const group = buckets.get(day) ?? [];
      group.push(item);
      buckets.set(day, group);
      for (const task of linked.get(item.id) ?? []) {
        const byDay = pins.get(task) ?? new Map();
        if (!byDay.has(day)) byDay.set(day, item);
        pins.set(task, byDay);
      }
    }
    return { buckets, pins };
  }, [goal.plan, items, days]);
  const rows = useMemo(() => {
    const dates = calendarDays(displayTimeZone());
    const plans = new Map((compare ? goal.plan?.baselines : undefined)?.map(plan => [plan.taskId, plan]));
    const featured = new Set(goal.plan?.featuredEvents);
    return items.flatMap(item => {
      if (item.kind === "event" && !featured.has(item.id)) return [];
      const plan = item.kind === "task" ? plans.get(item.id) : undefined;
      const current = scheduleSpan(item, days);
      const baseline = plan && scheduleSpan({ start: dates.start(plan.start), end: dates.start(addDays(plan.end, 1)) }, days);
      const span = current ?? baseline;
      return span ? [{ item, span, current, baseline, plan }] : [];
    });
  }, [items, days, goal.plan, compare]);

  const [link, setLink] = useState<{ from: string; to?: string; x: number; y: number }>();
  async function connectTasks(before: string, after: string) {
    const plan = goal.plan ?? { dependencies: [], milestones: [] };
    if (plan.dependencies.some(edge => edge.before === before && edge.after === after)) return;
    setSaving(true);
    setIssue("");
    try {
      await projectApi.updateGoal({ projectId: goal.id, expectedVersion: goal.version, plan: {
        ...plan, dependencies: [...plan.dependencies, { before, after }],
      } });
      setNotice(t("projects.plan.saved"));
      reload();
    } catch (error) { setIssue(errorText(error)); }
    finally { setSaving(false); }
  }

  const schedule = useMemo(() => {
    const index = new Map<string, number>();
    rows.forEach(({ item }, i) => { if (item.kind === "task") index.set(item.id, i); });
    type Path = { i: number; j: number; conflict: boolean; start: number; end: number };
    const lines = new Map<number, Path[]>();
    function connect(index: number, path: Path) {
      const bucket = lines.get(index) ?? [];
      bucket.push(path);
      lines.set(index, bucket);
    }
    const warnings = new Map<string, string>();
    const conflicts = new Set<string>();
    const tasks = new Map(items.filter(item => item.kind === "task").map(item => [item.id, item]));
    for (const { before, after } of goal.plan?.dependencies ?? []) {
      const from = tasks.get(before), to = tasks.get(after);
      if (!from || !to) continue;
      const conflict = from.status !== "done" && to.start !== undefined && (from.end ?? from.start ?? 0) > to.start;
      if (conflict && to.status !== "done") conflicts.add(after);
      if (from.status !== "done" && to.status !== "done" && (conflict || !warnings.has(after))) {
        warnings.set(after, t(conflict ? "projects.plan.overlap" : "projects.plan.blocked") + " · " + from.title);
      }
      const i = index.get(before), j = index.get(after);
      if (i === undefined || j === undefined) continue;
      const path = { i, j, conflict, start: rows[i].span.last + (from.end ? 1 : 0.5), end: rows[j].span.first + (to.end ? 0 : 0.5) };
      connect(i, path);
      connect(j, path);
    }
    return { lines, warnings, conflicts };
  }, [items, rows, goal.plan, t]);

  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    const measure = () => {
      const start = Math.max(0, Math.floor(el.scrollTop / rowHeight) - 5);
      const end = Math.ceil((el.scrollTop + el.clientHeight) / rowHeight) + 5;
      const width = el.clientWidth;
      setVisible(current => current.start === start && current.end === end && current.width === width ? current : { start, end, width });
    };
    if (el.dataset.month !== month.month) el.scrollTop = 0;
    el.dataset.month = month.month;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure);
    measure();
    return () => { observer.disconnect(); el.removeEventListener("scroll", measure); };
  }, [month.month, rows]);
  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    if (!rows.length && !agenda.buckets.size) return;
    const anchor = [month.month, width, visible.width, focusToday, searching ? rows[0]?.item.id : ""].join("/");
    if (centered.current === anchor) return;
    centered.current = anchor;
    const day = today >= 0 && today < length && !searching ? today : rows[0]?.span.first ?? agenda.buckets.keys().next().value ?? 0;
    el.scrollLeft = (day + 0.5) * width - (el.clientWidth - (el.querySelector(".pt-name")?.clientWidth ?? 0)) / 2;
  }, [month.month, width, rows, today, length, focusToday, searching, agenda, visible.width]);

  // Only draw paths incident to this window. A long dependency crossing it
  // with neither task here conveys no information and can cost thousands of paths.
  const paths = useMemo(() => {
    const result = [];
    for (let row = visible.start; row < visible.end; row++) {
      for (const path of schedule.lines.get(row) ?? []) {
        if (path.i === row || path.i < visible.start || path.i >= visible.end) result.push(path);
      }
    }
    return result;
  }, [schedule, visible]);
  const columns = useMemo(() => days.map((day, i) => ({
    ...day, today: today === i, off: weekDayOf(day.date) > 5,
    border: i % 7 === 0, muted: day.date.slice(0, 7) !== month.month.slice(0, 7),
  })), [days, today, month.month]);
  return <>
    {(issue || saving || notice) && <span className={issue ? "pp-alert" : "pt-saved"} role={issue ? "alert" : "status"}>
      {issue || (saving ? t("projects.plan.saving") : notice)}</span>}
    <div className="pt-table" ref={view} role="region" tabIndex={0} aria-label={t("projects.panel.gantt")}>
      <div className="pt-content" style={{ minWidth: "calc(var(--pt-name) + " + (width * length) + "px)" }}>
        <div className="pt-sticky">
        <div className="pt-header">
          <div className="pt-name">{t("projects.plan.title")}<span>{rows.length}</span></div>
          <div className="pt-track">
            {columns.map((day, index) => <div key={day.date} data-week={day.border} data-today={day.today}
              data-selected={range && index >= Math.min(range.first, range.last) && index <= Math.max(range.first, range.last)}
              data-off={day.off} data-muted={day.muted} title={date(day.start)}>
              <span>{weekday(day.start)}</span><b>{displayNumber(Number(day.date.slice(-2)))}</b>
              {create && <button type="button" className="pt-add-date" data-date={day.date}
                title={t("projects.plan.pickDay", { date: date(day.start) })}
                onClick={event => { if (!event.detail) create(day.date, day.date); }}
                onPointerDown={event => {
                  if (!event.isPrimary || event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  picking.current = true;
                  setRange({ first: index, last: index });
                }}
                onPointerMove={event => {
                  if (!picking.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  const box = event.currentTarget.parentElement!.parentElement!.getBoundingClientRect();
                  const last = Math.max(0, Math.min(length - 1, Math.floor(length * (event.clientX - box.left) / box.width)));
                  if (last !== range?.last) setRange({ first: index, last });
                }}
                onPointerUp={event => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  picking.current = false;
                  const last = range?.last ?? index;
                  setRange(undefined);
                  create(days[Math.min(index, last)].date, days[Math.max(index, last)].date);
                }}
                onLostPointerCapture={() => { picking.current = false; setRange(undefined); }}/>}

            </div>)}
          </div>
        </div>
        {track && <div className="pt-agenda">
          <div className="pt-name"><CalendarDays size={16}/>{t("projects.plan.track")}</div>
          <div className="pt-track">{columns.map((day, index) => {
            const entries = agenda.buckets.get(index);
            const Icon = entries?.some(hasRoom) ? Video : CalendarDays;
            const label = entries && (entries.length > 1 ? t("projects.plan.scheduleDate", { date: date(day.start), count: entries.length }) : entries[0].title);
            return <div key={day.date} data-off={day.off} data-week={day.border}>
              {entries && <button type="button" title={label} aria-label={label} data-group={entries.length > 1} data-zoom={zoom}
                onClick={() => entries.length > 1 ? setGroup(index) : adjust(entries[0])}>
                <Icon size={16}/>{entries.length > 1 ? <span>{entries.length}</span> : zoom >= 2 && <bdi>{entries[0].title}</bdi>}
              </button>}
            </div>;
          })}</div>
        </div>}
        </div>
        <div className="pt-rows" style={{ height: Math.max(1, rows.length) * rowHeight }}>
          <div className="pt-track pt-grid" aria-hidden="true">
            {columns.map(day => <div key={day.date} data-week={day.border} data-today={day.today} data-off={day.off}/>)}
            {target && <i className="pt-deadline" style={{ left: (target.first + 0.5) * 100 / length + "%" }}/>}
          </div>
          {!!paths.length && <svg className="pt-links" style={{ top: visible.start * rowHeight, height: (visible.end - visible.start) * rowHeight }}
            viewBox={"0 " + (visible.start * rowHeight) + " " + (length * width) + " " + ((visible.end - visible.start) * rowHeight)}
            preserveAspectRatio="none" aria-hidden>
            {paths.map(({ i, j, conflict, start, end }) => {
              const x1 = start * width, x2 = end * width;
              const y1 = (i + 0.5) * rowHeight, y2 = (j + 0.5) * rowHeight;
              const turn = y1 + Math.sign(j - i) * rowHeight / 2;
              const path = x2 > x1 + 18 ? `H${x2 - 10} V${y2}` : `h9 V${turn} H${x2 - 10} V${y2}`;
              return <path key={i + "/" + j} data-conflict={conflict} d={`M${x1} ${y1} ${path} H${x2 - 2} m-5 -4 l5 4 -5 4`}/>;
            })}
          </svg>}
          {(goal.plan?.milestones ?? []).map(mark => {
            const day = daysBetween(days[0].date, mark.date);
            if (day < 0 || day >= length) return null;
            return <div key={mark.id} className="pt-marker" data-done={mark.done} title={mark.title}
              style={{ left: "calc(var(--pt-name) + (100% - var(--pt-name)) * " + ((day + 0.5) / length) + ")" }}>
              {openMark ? <button type="button" onClick={() => openMark(mark)} aria-label={mark.title}><i/></button> : <i/>}</div>;
          })}
          {rows.slice(visible.start, visible.end).map(({ item, current, baseline, plan }, i) => {
            const state = stateOf(item);
            const format = item.allDay ? date : detailed;
            const title = item.title || t(`projects.panel.kind.${item.kind}`);
            const when = item.start === undefined ? t("projects.plan.unscheduled") : item.end ? t("projects.plan.inRange", {
              start: format(item.start!), end: format(item.end - Number(!!item.allDay)),
            }) : t("projects.plan.due", { date: format(item.start!) });
            const hint = state === "late" ? t(item.overdue ? "projects.summary.overdue" : "projects.plan.afterDue") + " · " + when : when;
            const editable = item.kind === "task" && item.editable && item.version && item.status === "open" && goal.state === "active" && goal.canEdit && !saving;
            const warning = item.kind === "task" && schedule.warnings.get(item.id);
            const detail = [item.assignee, hint].filter(Boolean).join(" · ");
            const Icon = item.status === "done" ? Check : item.kind === "task" ? ListChecks : CalendarDays;
            return <div key={[item.kind, item.id, item.start].join("/")} className="pt-row" data-state={state} data-task={item.kind === "task" ? item.id : undefined} data-target={link?.to === item.id}
              onClick={event => { if (moved.current && event.detail) moved.current = false; else adjust(item); }}
              onPointerDownCapture={() => { moved.current = false; }}
              title={[title, detail, warning].filter(Boolean).join(" · ")} style={{ top: (visible.start + i) * rowHeight, height: rowHeight }}>
              <div className="pt-name">
                {item.assigneeId ? <PersonChip className="prj-avatar" id={item.assigneeId} name={item.assignee} size={22}/> : <Icon size={18}/>}
                <div role="button" tabIndex={0} onKeyDown={event => {
                  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); adjust(item); }
                }}><bdi>{title}</bdi><small className="pt-detail" data-warning={schedule.conflicts.has(item.id)}>{warning || detail}</small>
                <small className="pt-short">{item.end ? t("projects.plan.inRange", {
                  start: date(item.start!), end: date(item.end - 1),
                }) : item.start === undefined ? when : date(item.start)}</small></div></div>
              <div className="pt-line" data-compare={compare && !!baseline}>
                {track && Array.from(agenda.pins.get(item.id) ?? [], ([day, event]) =>
                  <button className="pt-meeting-pin" type="button" key={day} title={event.title} aria-label={event.title}
                    style={{ left: (day + 0.5) * 100 / length + "%" }}
                    onClick={click => { click.stopPropagation(); adjust(event); }}><Video size={14}/></button>)}
                {[current, baseline].map((span, layer) => {
                  if (!span) return null;
                  const planned = layer === 1;
                  const milestone = !planned && !item.end && item.kind === "task";
                  const active = drag?.id === item.id && drag.baseline === planned ? drag : undefined;
                  const first = span.first + (active && active.part !== "end" ? active.days : 0);
                  const last = span.last + (active && active.part !== "start" ? active.days : 0);
                  return <Fragment key={layer}>
                    <span className={planned ? "pt-baseline" : milestone ? "pt-point" : "pt-bar"} data-edit={!!editable} data-drag={!!active}
                      title={planned && plan ? t("projects.plan.baseline") + " · " + plan.start + " – " + plan.end : editable ? t("projects.plan.move") : undefined}
                      onPointerDown={event => {
                        if (!editable || !event.isPrimary || event.button !== 0) return;
                        const el = event.currentTarget;
                        el.setPointerCapture(event.pointerId);
                        const part = (event.target as HTMLElement).dataset.part as DragPart | undefined;
                        setDrag({ baseline: planned, id: item.id, pointer: event.pointerId, part: part ?? "move", days: 0,
                          x: event.clientX, scale: el.parentElement!.getBoundingClientRect().width / length });
                      }}
                      onPointerMove={event => {
                        if (!active || active.pointer !== event.pointerId) return;
                        const days = Math.round((event.clientX - active.x) / active.scale);
                        if (days !== active.days) setDrag({ ...active, days });
                      }}
                      onPointerUp={event => {
                        if (active?.pointer !== event.pointerId) return;
                        setDrag(undefined);
                        void drop(item, active);
                      }}
                      onLostPointerCapture={() => setDrag(undefined)}
                      onPointerCancel={() => setDrag(undefined)}
                      style={{
                      left: 100 * (first + Number(milestone) * 0.5) / length + "%",
                      width: milestone ? undefined : 100 * Math.max(0.5, last + 1 - first) / length + "%",
                      borderTopLeftRadius: span.continued ? 0 : undefined, borderBottomLeftRadius: span.continued ? 0 : undefined,
                      borderTopRightRadius: span.continues ? 0 : undefined, borderBottomRightRadius: span.continues ? 0 : undefined,
                    }}>
                      {!planned && !milestone && (last - first + 1) * width > 90 && title}
                      {!milestone && editable && <>
                        {!span.continued && <i data-part="start"/>}
                        {!span.continues && <i data-part="end"/>}
                      </>}
                    </span>
                    {active && !!active.days && <b className="pt-bubble" style={{ left: (100 * first / length) + "%" }}>
                      {active.days > 0 && "+"}{active.days} · {days[first] && date(days[first].start)}{!milestone && days[last] && " – " + date(days[last].start)}
                    </b>}
                    {!planned && editable && !span.continues && <i className="pt-connector" title={t("projects.plan.linkDrag")}
                      style={{ left: 100 * (last + 1) / length + "%" }}
                      onPointerDown={event => {
                        if (!event.isPrimary || event.button !== 0) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        setLink({ from: item.id, x: event.clientX, y: event.clientY });
                      }}
                      onPointerMove={event => {
                        if (!link || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                        const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".pt-row");
                        const to = row?.dataset.task;
                        setLink({ from: item.id, to: to !== item.id ? to : undefined, x: event.clientX, y: event.clientY });
                      }}
                      onPointerUp={() => {
                        moved.current = true;
                        if (link?.to) void connectTasks(item.id, link.to);
                        setLink(undefined);
                      }}
                      onLostPointerCapture={() => setLink(undefined)}/>}
                  </Fragment>;
                })}
              </div>
            </div>;
          })}
        </div>
      </div>
    </div>
    {link && <span className="pt-link-hint" style={{ left: link.x, top: link.y }}>{t("projects.plan.linkDrag")}</span>}
    {group !== undefined && <Dialog className="psect-dialog pt-composer" title={date(days[group].start)} onClose={() => setGroup(undefined)}>
      <div className="pt-related">{agenda.buckets.get(group)?.map(item => <button type="button" key={item.id + "/" + item.start}
        onClick={() => { setGroup(undefined); adjust(item); }}>
        {hasRoom(item) ? <Video size={18}/> : <CalendarDays size={18}/>}<bdi>{item.title}</bdi>{!item.allDay && detailed(item.start!)}
      </button>)}</div>
    </Dialog>}
    {!rows.length && !agenda.buckets.size && <p className="pt-empty">{t("projects.plan.inMonth")}</p>}
    <div className="pt-key">
      <span data-state="planned">{t("projects.plan.scheduled")}</span><span data-state="done">{t("projects.summary.done")}</span>
      <span data-state="late">{t("projects.summary.overdue")}</span><span data-state="event">{t("projects.panel.kind.event")}</span>
      {compare && <span className="pt-base-key">{t(goal.plan?.baselines?.length ? "projects.plan.baseline" : "projects.plan.noPlan")}</span>}
      <span className="pt-diamond">{t("projects.plan.landmark")}</span>
      {target && <b>{t("projects.panel.deadline", { date: date(deadline!) })}</b>}
    </div>
  </>;
}

function ScheduleList({ items, edit, open, filtered }: {
  open(item: ProjectItem): void;
  items: ProjectItem[]; edit?: (item: ProjectItem) => void; filtered: boolean;
}) {
  const t = useT(), locale = useLocale();
  const [page, setPage] = useState(0);
  const size = 50;
  const pages = Math.ceil(items.length / size);
  const current = Math.min(page, Math.max(0, pages - 1));
  const date = displayDateFormatter(locale, { month: "short", day: "numeric" });
  const hour = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  function dates(item: ProjectItem) {
    if (item.start === undefined) return t("projects.plan.unscheduled");
    const start = date(item.start);
    if (!item.end) return t("projects.plan.due", { date: item.allDay ? start : start + " " + hour(item.start) });
    const end = date(item.end - Number(!!item.allDay));
    if (start !== end) return start + " – " + end;
    return item.allDay ? start : start + " · " + hour(item.start) + " – " + hour(item.end);
  }
  return <div className="pt-list">
    <div className="pt-columns">
      <span>{t("projects.plan.item")}</span><span>{t("projects.team.owner")}</span>
      <span>{t("projects.plan.dates")}</span><span>{t("projects.filter.state")}</span>
    </div>
    {!items.length && <p className="pt-empty">{t(filtered ? "projects.plan.noResults" : "projects.panel.empty.progress")}</p>}
    {items.slice(current * size, (current + 1) * size).map(item => {
      const state = stateOf(item);
      const label = dates(item);
      const status = state === "done" ? "projects.panel.status.done" : state === "late" ? "projects.summary.overdue"
        : state === "event" ? "projects.panel.kind.event" : "projects.panel.status.open";
      return <div className="pt-entry" key={[item.kind, item.id, item.start].join("/")} data-state={state}>
        <a href={item.href} title={item.title} onClick={event => {
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey) { event.preventDefault(); open(item); }
        }}>
          {state === "event" ? hasRoom(item) ? <Video size={18}/> : <CalendarDays size={18}/> : state === "done" ? <Check size={18}/> : <ListChecks size={18}/>}
          <bdi>{item.title}</bdi>
        </a>
        {item.assigneeId ? <PersonChip id={item.assigneeId} name={item.assignee} size={24}/> : <bdi>{item.assignee || "—"}</bdi>}
        {edit && item.kind === "task" && item.editable && item.status === "open" ?
          <button type="button" className="pt-edit-date" data-empty={item.start === undefined}
            title={t("projects.plan.adjust")} onClick={() => edit(item)}>{label}</button> : <span>{label}</span>}
        <span className="pt-state">{t(status)}</span>
      </div>;
    })}
    {pages > 1 && <div className="pt-pages">
      <button type="button" aria-label={t("projects.panel.previous")} disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={18}/></button>
      <span>{displayNumber(current + 1)} / {displayNumber(pages)}</span>
      <button type="button" aria-label={t("projects.panel.next")} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight size={18}/></button>
    </div>}
  </div>;
}

export function ProjectSchedule({ rows, month, deadline, offset, change, goal, reload, saved, create, composer, editGoal, actions }: ScheduleProps & {
  composer?: ReactNode; editGoal?(): void;
  actions(commands: { newEvent?(): void; instant?(): void; milestone(): void }): ReactNode;
  rows: ProjectRow[]; month: ProjectMonthGrid; deadline?: number; offset: number; change(value: number): void;
}) {
  const t = useT();
  const locale = useLocale();
  const [view, setView] = useState<"list" | "gantt" | "calendar">("list");
  const meeting = useProjectMeetings();
  const [mark, setMark] = useState<ProjectMilestone>();
  const [planning, setPlanning] = useState(false);
  const calendar = view === "calendar";
  const [adjusting, setAdjusting] = useState<ProjectItem>();
  const [focusToday, setFocusToday] = useState(0);
  const [track, setTrack] = useState(true);
  const [compare, setCompare] = useState(true);
  const [zoom, setZoom] = useState(0);
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const host = useRef<HTMLElement>(null);
  useEffect(() => {
    const sync = () => setExpanded(document.fullscreenElement === host.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  const { unscheduled, tasks, completed, allTasks } = useMemo(() => {
    const tasks = rows.flatMap(({ item }) => item?.kind === "task" && item.status !== "dismissed" ? [item] : []);
    return {
      allTasks: tasks, unscheduled: tasks.filter(item => item.start === undefined),
      tasks: tasks.length, completed: tasks.filter(item => item.status === "done").length,
    };
  }, [rows]);
  const dated = useMemo(() => scheduledItems(rows), [rows]);
  const items = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const all = view === "list" || view === "gantt" && compare ? [...unscheduled, ...dated] : dated;
    return all.filter(item => item.status !== "dismissed" && (!term || item.title.toLocaleLowerCase().includes(term))
      && (!filter || (filter === "open" ? item.kind === "task" && item.status !== "done" : filter === item.kind)));
  }, [dated, unscheduled, query, filter, view, compare]);
  const heading = displayDate(month.days[7].start, locale, { year: "numeric", month: "long" });
  const canEdit = goal.canEdit && goal.state === "active";
  const surface = useScheduleSurface(goal, allTasks, calendar, offset ? month.month : month.today, reload, setAdjusting);
  const openMark = (existing?: ProjectMilestone) => setMark(existing ?? {
    id: crypto.randomUUID(), date: offset ? month.month : month.today, title: "", done: false, taskIds: [],
  });
  return <section ref={host} className="pt-schedule" aria-label={t("projects.panel.title.progress")}>
    <div className="pt-tools pt-primary">
      <div className="pt-switch">
        {(["list", "gantt", "calendar"] as const).map(mode => <button type="button" key={mode}
          aria-pressed={view === mode} onClick={() => setView(mode)}>
          {t(mode === "list" ? "projects.plan.list" : mode === "calendar" ? "projects.panel.kind.calendar" : "projects.panel.gantt")}
        </button>)}
      </div>
      <div className="pt-controls">
        {!calendar && <><label className="pt-search"><Search size={16}/><input type="search" value={query} onChange={e => setQuery(e.target.value)}
          aria-label={t("projects.plan.search")} placeholder={t("projects.plan.search")}/></label>
        <SelectControl className="ow-ui-select" value={filter} aria-label={t("projects.plan.filter")} onChange={e => setFilter(e.target.value)}>
          <option value="">{t("projects.plan.all")}</option><option value="open">{t("projects.plan.focus")}</option>
          <option value="task">{t("projects.panel.kind.task")}</option><option value="event">{t("projects.panel.kind.event")}</option>
        </SelectControl></>}
        {actions({ newEvent: surface.create ? () => surface.create?.() : undefined, instant: meeting ? () => surface.start() : undefined, milestone: openMark })}
      </div>
    </div>
    <details className="pp-overview" onToggle={event => setPlanning(event.currentTarget.open)}>
      <summary><ChevronRight size={18}/>{t("projects.plan.overview")}
        <span>{t("projects.plan.completedCount", { done: completed, count: tasks })}</span>
      </summary>
      {planning && <PlanControls goal={goal} edit={editGoal} reload={reload}/>}
    </details>
    {mark && <PlanControls goal={goal} initial={mark} dismiss={() => setMark(undefined)} reload={reload}/>}
    {view === "gantt" && <div className="pt-tools">
      <div className="pt-controls">
        <button type="button" className="pt-today" onClick={() => { change(0); setFocusToday(value => value + 1); }}>{t("projects.month.today")}</button>
        <button type="button" aria-label={t("projects.month.previous")} onClick={() => change(offset - 1)}><ChevronLeft size={20}/></button>
        <button type="button" aria-label={t("projects.month.next")} onClick={() => change(offset + 1)}><ChevronRight size={20}/></button>
        <strong aria-live="polite">{heading}</strong>
      </div>
      <div className="pt-controls">
        <button type="button" className="pt-compare" aria-pressed={track} onClick={() => setTrack(!track)}>
          <CalendarDays size={16}/>{t("projects.plan.track")}</button>
        {!!unscheduled.length && <button type="button" className="pt-undated" onClick={() => { setQuery(""); setFilter(""); setView("list"); }}>
          {t("projects.plan.unscheduled")} · {displayNumber(unscheduled.length)}</button>}
        <button type="button" className="pt-compare" aria-pressed={compare} onClick={() => setCompare(!compare)}>
          {compare && <Check size={16}/>}{t("projects.plan.compare")}</button>
        <button type="button" title={t("projects.plan.zoomOut")} disabled={!zoom} onClick={() => setZoom(n => n - 1)}><ZoomOut size={18}/></button>
        <button type="button" title={t("projects.plan.zoomIn")} disabled={zoom === columnWidths.length - 1} onClick={() => setZoom(n => n + 1)}><ZoomIn size={18}/></button>
        {document.fullscreenEnabled && <button type="button" title={t(expanded ? "projects.plan.collapse" : "projects.plan.expand")}
          onClick={() => expanded ? void document.exitFullscreen() : void host.current?.requestFullscreen().catch(() => undefined)}>
          {expanded ? <Minimize size={18}/> : <Maximize size={18}/>}</button>}
      </div>
    </div>}
    {view === "list" ? <ScheduleList key={JSON.stringify([query, filter])} items={items}
      open={surface.open} edit={canEdit ? setAdjusting : undefined} filtered={!!query || !!filter}/>
      : calendar ? (!surface.create && <ProjectMonth key={month.month} month={month} items={items} deadline={deadline}/>)
      : <Gantt track={track} mark={canEdit ? openMark : undefined} compare={compare} goal={goal} reload={reload} saved={saved} adjust={surface.open} create={create} focusToday={focusToday} searching={!!query.trim()} month={month} items={items} zoom={zoom} deadline={deadline}/>}
    {adjusting && <TaskTiming goal={goal} reload={reload} task={adjusting} close={() => setAdjusting(undefined)}
      editable={!!(canEdit && adjusting.editable && adjusting.status === "open")}
      start={meeting && canEdit ? () => { surface.start(adjusting); setAdjusting(undefined); } : undefined}
      schedule={meeting && canEdit && surface.create ? () => { surface.create?.(adjusting); setAdjusting(undefined); } : undefined}
      related={surface.related(adjusting, dated)}
      open={item => { setAdjusting(undefined); surface.open(item); }}/>}
    {surface.surface}
    {composer}
  </section>;
}

function TaskDiscussions({ items, open }: { items: ProjectItem[]; open(item: ProjectItem): void }) {
  const t = useT(), locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const date = displayDateFormatter(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const row = (item: ProjectItem) =>
    <button key={[item.kind, item.id, item.start].join("/")} type="button" title={item.title} onClick={() => open(item)}>
      <Video size={16}/><bdi>{item.title}</bdi>
      <span>{item.kind === "meeting" ? t("projects.plan.roomReady") : date(item.start!)}</span>
    </button>;
  return <div className="pt-discussions">
    <div className="pt-related">{row(items[0])}</div>
    {items.length > 1 && <button type="button" className="pt-more-meetings" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>
      {expanded ? t("projects.plan.fewerMeetings") : t("projects.plan.moreMeetings", { count: displayNumber(items.length - 1) })}
      <ChevronDown size={16} aria-hidden/>
    </button>}
    {expanded && items.length > 1 && <div className="pt-related pt-other-meetings">{items.slice(1).map(row)}</div>}
  </div>;
}

function TaskTiming({ goal, reload, task, close, editable, start: call, schedule, related, open }: {
  editable: boolean; start?(): void; schedule?(): void; related: ProjectItem[]; open(item: ProjectItem): void;
  goal: ProjectRecord; reload(): void; task: ProjectItem; close(): void }) {
  const t = useT();
  const locale = useLocale();
  const zone = task.timeZone ?? displayTimeZone();
  const local = (at: number) => createTimeService().toLocal(instant(at), zone).slice(0, 16);
  const originalStart = task.end ? local(task.start!) : "";
  const originalEnd = task.end ? local(task.end) : "";
  const [start, setStart] = useState(originalStart);
  const [end, setEnd] = useState(originalEnd);
  const [snapshot] = useState(goal);
  const [initial] = useState(() => taskExtras(snapshot.plan, task.id));
  const [extras, setExtras] = useState(initial);
  const [history, setHistory] = useState<ScheduleChange[]>([]);
  const [loadHistory, setLoadHistory] = useState(!!task.projectList);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [planSaved, setPlanSaved] = useState(false);
  useEffect(() => {
    if (!loadHistory) return;
    const controller = new AbortController();
    void callCapability<{ scheduleChanges?: ScheduleChange[] }>("todos.item.get", { item: task.id }, { signal: controller.signal })
      .then(item => setHistory(item.scheduleChanges ?? []), reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [task.id, loadHistory]);
  function move(value: string) {
    if (value) setEnd(start && end > start ? addLocal(value, localMilliseconds(end) - localMilliseconds(start)).slice(0, 16) : addLocal(value, 3600000).slice(0, 16));
    else setEnd("");
    setStart(value);
  }
  const invalid = !!(start || end) && (!start || end <= start);
  async function save() {
    if (!editable || busy || invalid || invalidExtras(extras)) return;
    setBusy(true);
    try {
      if (extras !== initial && !planSaved) {
        await saveExtras(snapshot, task.id, extras);
        setPlanSaved(true);
      }
      if (start !== originalStart || end !== originalEnd) {
        await callCapability(start ? "todos.item.schedule" : "todos.item.unschedule", {
          item: task.id, expectedVersion: task.version, ...(start && { start, end, timeZone: zone }),
        });
      }
      close();
      reload();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <Dialog className="psect-dialog pt-composer" title={t("projects.plan.timing")} onClose={() => { if (!busy) close(); }}>
    <form className="psect-stack" onSubmit={e => { e.preventDefault(); void save(); }}>
      <strong className="pt-task-name" dir="auto">{task.title}</strong>
      <div className="pt-choices pt-task-actions">
        {call && <button type="button" disabled={busy} onClick={call}><Video size={16}/>{t("projects.plan.instant")}</button>}
        {schedule && <button type="button" disabled={busy} onClick={schedule}><CalendarDays size={16}/>{t("projects.plan.scheduleMeeting")}</button>}
        <a href={task.href}>{t("projects.plan.taskOpen")}</a>
      </div>
      {!!related.length && <TaskDiscussions items={related} open={open}/>}
      {editable && <><div className="pt-times">
        <label>{t("projects.plan.start")}<input type="datetime-local" value={start} onChange={e => move(e.target.value)}/></label>
        <label>{t("projects.plan.end")}<input type="datetime-local" value={end} onChange={e => setEnd(e.target.value)}/></label>
      </div>
      {invalid && <p className="pp-alert">{t("projects.plan.rangeError")}</p>}
      {start && <button type="button" disabled={busy} className="text-button" onClick={() => move("")}>{t("projects.plan.clear")}</button>}
      <fieldset className="pt-fields" disabled={busy || planSaved}>
        <TaskExtras id={task.id} goal={snapshot} value={extras} change={setExtras} first={start.slice(0, 10)} last={end.slice(0, 10)}/>
      </fieldset></>}
      {!loadHistory && <button type="button" className="text-button" onClick={() => setLoadHistory(true)}>{t("projects.plan.history")}</button>}
      {!!history.length && <details className="pt-history" open={!task.projectList || undefined}>
        <summary>{t("projects.plan.history")} · {translateParts("projects.plan.author", {
          name: <PersonChip key={history[0].by} id={history[0].by} name={history[0].name} size={20}/>,
        })}</summary>
        <div>{history.slice().reverse().map((record, i) => <p key={i}>
          {translateParts(record.fields.includes("created") ? "projects.plan.added"
            : record.fields.includes("done") ? "projects.plan.doneBy"
            : record.fields.includes("reopened") ? "projects.plan.reopenedBy"
            : record.fields.includes("planned") ? "projects.plan.scheduling" : "projects.plan.changed", {
              name: <PersonChip key={record.by} id={record.by} name={record.name} size={20}/>,
            })}
          {" · "}{displayDate(Date.parse(record.at), locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
          {record.from && <small>{record.from.replace(/T(\d\d:\d\d)(:\d\d)?/g, " $1")}</small>}
          {record.to && <small>→ {record.to.replace(/T(\d\d:\d\d)(:\d\d)?/g, " $1")}</small>}
        </p>)}</div>
      </details>}
      {error && <p role="alert" className="pp-alert">{error}</p>}
      <div className="dialog-actions pt-submit">
        <small>{zone}</small>
        <button type="button" disabled={busy} className="text-button" onClick={close}>{t("workspace.cancel")}</button>
        {editable && <button type="submit" className="psect-primary" disabled={busy || invalid || invalidExtras(extras)}>{t("projects.save")}</button>}
      </div>
    </form>
  </Dialog>;
}
