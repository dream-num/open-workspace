import { useMemo, useState } from "react";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Check, ChevronRight, Link as LinkIcon, Plus, X } from "@open-workspace/client-core/ui/icons";
import type { ProjectMilestone, ProjectPlan, ProjectRecord } from "@open-workspace/core/projects";
import { calendarDays } from "@open-workspace/intl/time";
import { projectApi } from "./project-api";
import "./project-plan.css";

const empty: ProjectPlan = { milestones: [], dependencies: [] };
const ordered = (plan: ProjectPlan) => [...plan.milestones].sort((a, b) => a.date.localeCompare(b.date));
function projectTasks(goal: ProjectRecord) {
  return new Map(goal.bindings.filter(b => b.resource.type === "todos.item" && b.title && b.taskSchedule?.state !== "dismissed")
    .map(b => [b.resource.id, b]));
}

export function PlanSummary({ goal, edit }: { goal: ProjectRecord; edit?(): void }) {
  const t = useT(), locale = useLocale();
  const plan = goal.plan ?? empty;
  const tasks = useMemo(() => projectTasks(goal), [goal]);
  const dates = calendarDays(displayTimeZone());
  const next = ordered(plan).find(m => !m.done);
  if (!plan.objective && !plan.criteria && !next && !edit && !plan.milestones.length) return null;
  const complete = plan.milestones.filter(m => m.done).length;
  const percent = plan.milestones.length ? complete / plan.milestones.length
    : tasks.size ? [...tasks.values()].filter(b => b.taskSchedule?.state === "done").length / tasks.size : undefined;
  let finish = 0;
  for (const { taskSchedule: task } of tasks.values()) {
    if (task?.state !== "done" && task?.planned) finish = Math.max(finish, Date.parse(task.planned.endAt));
  }
  return <div className="pp-summary">
    <div className="pp-copy">
      <small>{t(plan.objective || edit ? "projects.plan.objective" : "projects.plan.milestones")}</small>
      {plan.objective && <strong dir="auto">{plan.objective}</strong>}
      {plan.criteria && <p>{t("projects.plan.criteria")} · <bdi>{plan.criteria}</bdi></p>}
      {edit && <button type="button" onClick={edit}>{t(plan.objective ? "projects.edit" : "projects.plan.change")}</button>}
    </div>
    {next && <div className="pp-next">
      <small>{t("projects.plan.recent")} · {displayDate(dates.start(next.date), locale, { month: "short", day: "numeric" })}</small>
      <strong dir="auto">{next.title}</strong>
      {finish > 0 && <p className={goal.deadlineAt && finish > Date.parse(goal.deadlineAt) ? "pp-alert" : ""}>
        {t("projects.plan.estimate", { date: displayDate(finish, locale, { month: "short", day: "numeric" }) })}</p>}
    </div>}
    {percent !== undefined && <div className="pp-progress" title={t("projects.plan.readable")}>
      <small>{t(plan.milestones.length ? "projects.plan.milestones" : "projects.plan.tasks")} · {Math.round(percent * 100)}%</small>
      <progress value={percent} max="1"/>
    </div>}
  </div>;
}

function TaskSelect({ tasks, value, choose, label }: {
  tasks: ReturnType<typeof projectTasks>; value: string; choose(id: string): void; label: string;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const available = Array.from(tasks).filter(([, row]) => row.title?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const options = available.slice(0, 50);
  if (value && !options.some(([id]) => id === value) && tasks.has(value)) options.unshift([value, tasks.get(value)!]);
  return <label>{label}
    {tasks.size > 50 && <input type="search" aria-label={label + " · " + t("projects.plan.find")}
      value={query} onChange={event => { setQuery(event.target.value); choose(""); }} placeholder={t("projects.plan.find")}/>}
    <SelectControl required value={value} aria-label={label} onChange={event => choose(event.target.value)}>
      <option value="">{t("projects.plan.select")} · {available.length}</option>
      {options.map(([id, row]) => <option key={id} value={id}>{row.title}</option>)}
    </SelectControl>
  </label>;
}

export function PlanControls({ goal, edit: editGoal, reload, initial, dismiss }: { initial?: ProjectMilestone; dismiss?(): void; goal: ProjectRecord; edit?: () => void; reload(): void }) {
  const edit = goal.canEdit && goal.state === "active";
  const t = useT(), locale = useLocale();
  const dates = calendarDays(displayTimeZone());
  const plan = goal.plan ?? empty;
  const tasks = useMemo(() => projectTasks(goal), [goal]);
  const [draft, setDraft] = useState<ProjectMilestone | undefined>(initial);
  const [links, setLinks] = useState(false);
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(50);
  const [version, setVersion] = useState(goal.version);
  function close() {
    dismiss?.();
    setDraft(undefined);
    setLimit(50);
    setLinks(false);
    setSearch("");
    setError("");
    setBefore("");
    setAfter("");
  }
  async function save(next: ProjectPlan) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await projectApi.updateGoal({ projectId: goal.id, expectedVersion: version, plan: next });
      close();
      reload();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  function setMilestone(item: ProjectMilestone) {
    setVersion(goal.version);
    setDraft(item);
  }
  function addLink() {
    const reached = new Set([after]);
    const edges = new Map<string, string[]>();
    for (const pair of plan.dependencies) {
      const rows = edges.get(pair.before) ?? [];
      rows.push(pair.after);
      edges.set(pair.before, rows);
    }
    for (const id of reached) for (const other of edges.get(id) ?? []) reached.add(other);
    if (reached.has(before) || edges.get(before)?.includes(after)) return setError(t("projects.plan.cycle"));
    void save({ ...plan, dependencies: [...plan.dependencies, { before, after }] });
  }
  const term = search.trim().toLocaleLowerCase();
  const selected = new Set(draft?.taskIds);
  const matching = draft ? Array.from(tasks).filter(([, row]) => row.title?.toLocaleLowerCase().includes(term)) : [];
  const edges = links ? plan.dependencies.filter(edge => !term || [edge.before, edge.after]
    .some(id => tasks.get(id)?.title?.toLocaleLowerCase().includes(term))) : [];
  const more = (count: number) => count > limit && <button className="text-button" type="button"
    onClick={() => setLimit(value => value + 50)}>{t("projects.plan.moreItems")} · {count - limit}</button>;
  const remaining = plan.milestones.filter(item => item.id !== draft?.id);
  const footer = <>{error && <p role="alert" className="pp-alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" disabled={busy} onClick={close}>{t("workspace.cancel")}</button>
      {edit && <button className="primary" type="submit" disabled={busy || (links && (!before || !after))}>
        {t(links ? "projects.plan.add" : "projects.save")}</button>}
    </div></>;
  return <>
    {!initial && <><PlanSummary goal={goal} edit={editGoal}/>
    {(edit || plan.milestones.length > 0 || plan.dependencies.length > 0) && <div className="pp-track">
      {ordered(plan).map(item => {
        const available = item.taskIds.flatMap(id => tasks.get(id)?.taskSchedule ?? []);
        const done = available.filter(task => task.state === "done").length;
        const warn = !item.done && (item.date < dates.today || available.some(task => task.state !== "done" &&
          (task.overdue || (task.planned && Date.parse(task.planned.endAt) > dates.end(item.date)))));
        return <button type="button" key={item.id} disabled={!edit} onClick={() => setMilestone(item)}
          data-stage={item.done ? "done" : warn ? "risk" : "open"} title={item.title}>
          {item.done ? <Check size={16}/> : <i/>}
          <span><bdi>{item.title}</bdi><small>
            {displayDate(dates.start(item.date), locale, { month: "short", day: "numeric" })}
            {available.length > 0 && " · " + done + "/" + available.length}
            {warn && " · " + t(item.date < dates.today ? "projects.plan.late" : "projects.plan.risk")}
          </small></span>
        </button>;
      })}
      {edit && <button type="button" onClick={() => setMilestone({ id: crypto.randomUUID(), date: dates.today, title: "", done: false, taskIds: [] })}>
        <Plus size={16}/>{t("projects.plan.new")}</button>}
      <button type="button" onClick={() => { setLinks(true); setVersion(goal.version); }}>
        <LinkIcon size={16}/>{t("projects.plan.links")} · {plan.dependencies.length}</button>
    </div>}
    </>}
    {draft && <Dialog className="prj-dialog" title={t(remaining.length === plan.milestones.length ? "projects.plan.new" : "projects.plan.edit")} onClose={() => { if (!busy) close(); }}>
      <form onSubmit={event => { event.preventDefault(); void save({ ...plan, milestones: [...remaining, draft] }); }}>
        <label>{t("projects.plan.name")}<input required autoFocus maxLength={240} value={draft.title}
          onChange={event => setDraft({ ...draft, title: event.target.value })}/></label>
        <label>{t("projects.plan.date")}<input type="date" required value={draft.date} onChange={e => setDraft({ ...draft, date: e.target.value })}/></label>
        <label className="prj-check"><input type="checkbox" checked={draft.done} onChange={e => setDraft({ ...draft, done: e.target.checked })}/>{t("projects.plan.reached")}</label>
        {!!tasks.size && <><label>{t("projects.plan.tasks")} · {draft.taskIds.length}
          <input type="search" placeholder={t("projects.plan.find")} value={search} onChange={e => { setSearch(e.target.value); setLimit(50); }}/></label>
          <div className="pp-choices">{matching.slice(0, limit).map(([id, row]) =>
            <label className="prj-check" key={id}><input type="checkbox" checked={selected.has(id)}
              onChange={e => setDraft({ ...draft, taskIds: e.target.checked ? [...draft.taskIds, id] : draft.taskIds.filter(key => key !== id) })}/>
              <bdi>{row.title}</bdi></label>)}{more(matching.length)}</div></>}
        {remaining.length !== plan.milestones.length && <button type="button" className="text-button pp-alert" disabled={busy}
          onClick={() => void save({ ...plan, milestones: remaining })}>{t("projects.plan.remove")}</button>}
        {footer}
      </form>
    </Dialog>}
    {links && <Dialog className="prj-dialog" title={t("projects.plan.links")} onClose={() => { if (!busy) close(); }}>
      <form onSubmit={e => { e.preventDefault(); if (edit && before && after) addLink(); }}>
        {plan.dependencies.length > 50 && <input type="search" aria-label={t("projects.plan.findLink")}
          placeholder={t("projects.plan.findLink")} value={search} onChange={e => { setSearch(e.target.value); setLimit(50); }}/>}
        <div className="pp-choices">{edges.slice(0, limit).map((edge, i) => <div className="pp-edge" key={i}>
          <bdi>{tasks.get(edge.before)?.title}</bdi><ChevronRight size={16}/><bdi>{tasks.get(edge.after)?.title}</bdi>
          {edit && <button type="button" disabled={busy} className="text-button" aria-label={t("projects.plan.remove")}
            onClick={() => void save({ ...plan, dependencies: plan.dependencies.filter(item => item !== edge) })}><X size={16}/></button>}
        </div>)}{more(edges.length)}</div>
        {edit && (tasks.size < 2 ? <p>{t("projects.plan.need")}</p> : <>
          <TaskSelect tasks={tasks} value={before} choose={setBefore} label={t("projects.plan.before")}/>
          <TaskSelect tasks={tasks} value={after} choose={setAfter} label={t("projects.plan.after")}/>
        </>)}
        {footer}
      </form>
    </Dialog>}
  </>;
}
