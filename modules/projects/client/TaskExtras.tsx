import { useMemo, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Check, Plus, X } from "@open-workspace/client-core/ui/icons";
import type { ProjectPlan, ProjectRecord } from "@open-workspace/core/projects";
import { projectApi } from "./project-api";

export function taskExtras(plan?: ProjectPlan, id = "") {
  const baseline = plan?.baselines?.find(item => item.taskId === id);
  return {
    start: baseline?.start ?? "", end: baseline?.end ?? "",
    before: plan?.dependencies.filter(edge => edge.after === id).map(edge => edge.before) ?? [],
    marks: plan?.milestones.filter(item => item.taskIds.includes(id)).map(item => item.id) ?? [],
    title: "", date: "",
  };
}
export type Extras = ReturnType<typeof taskExtras>;
export function invalidExtras(value: Extras) {
  return (!!value.start || !!value.end) && (!value.start || value.end < value.start)
    || !!value.title.trim() !== !!value.date;
}

export async function saveExtras(goal: ProjectRecord, id: string, value: Extras) {
  const plan = goal.plan ?? { milestones: [], dependencies: [] };
  const baselines = (plan.baselines ?? []).filter(row => row.taskId !== id);
  if (value.start) baselines.push({ taskId: id, start: value.start, end: value.end });
  const dependencies = plan.dependencies.filter(edge => edge.after !== id);
  for (const before of value.before) dependencies.push({ before, after: id });
  const milestones = plan.milestones.map(mark => {
    const taskIds = mark.taskIds.filter(task => task !== id);
    if (value.marks.includes(mark.id)) taskIds.push(id);
    return { ...mark, taskIds };
  });
  if (value.title.trim()) milestones.push({ id: crypto.randomUUID(), title: value.title.trim(), date: value.date, done: false, taskIds: [id] });
  await projectApi.updateGoal({ projectId: goal.id, expectedVersion: goal.version, plan: { ...plan, baselines, milestones, dependencies } });
}

export function TaskExtras({ goal, id, value, change, first, last }: {
  goal: ProjectRecord; id?: string; value: Extras; change(value: Extras): void; first?: string; last?: string;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [markSearch, setMarkSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState({ plan: false, links: false, marks: false });
  const tasks = useMemo(() => new Map(goal.bindings.filter(b => b.resource.type === "todos.item"
    && b.resource.id !== id && b.title && b.taskSchedule?.state !== "dismissed").map(b => [b.resource.id, b.title!])), [goal, id]);
  const options = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const result = [];
    for (const [key, title] of tasks) {
      if (!value.before.includes(key) && (!term || title.toLocaleLowerCase().includes(term))) result.push({ key, title });
      if (result.length >= 20) break;
    }
    return result;
  }, [tasks, query, value.before]);
  function button(key: keyof typeof expanded, label: string, filled: boolean) {
    const Icon = filled ? Check : Plus;
    return <button type="button" aria-expanded={expanded[key]} aria-pressed={expanded[key] || filled}
      onClick={() => setExpanded({ ...expanded, [key]: !expanded[key] })}><Icon size={14}/>{label}</button>;
  }
  return <div className="pt-extras">
    <div className="pt-choices">
      {button("plan", t("projects.plan.baseline"), !!value.start)}
      {button("links", t("projects.plan.depends"), !!value.before.length)}
      {button("marks", t("projects.plan.mark"), !!(value.title || value.marks.length))}
    </div>
    {!expanded.plan && value.start && <small>{t("projects.plan.baseline")} · {value.start} – {value.end}</small>}
    {!expanded.links && !!value.before.length && <small>{t("projects.plan.before")} · {value.before.map(key => tasks.get(key)).join(" · ")}</small>}
    {!expanded.marks && !!(value.marks.length || value.title) && <small>{t("projects.plan.mark")} · {[
      ...(goal.plan?.milestones.filter(m => value.marks.includes(m.id)).map(m => m.title) ?? []), value.title,
    ].filter(Boolean).join(" · ")}</small>}
    {expanded.plan && <section>
      <div className="psect-header">
        <strong>{t("projects.plan.onlyGantt")}</strong>
        {value.start || value.end ? <button type="button" onClick={() => change({ ...value, start: "", end: "" })}>{t("projects.plan.remove")}</button>
          : first && last && <button type="button" onClick={() => change({ ...value, start: first, end: last })}>{t("projects.plan.copy")}</button>}
      </div>
      <div className="pt-times">
        <label>{t("projects.plan.baseStart")}<input type="date" value={value.start} onChange={event => {
          const start = event.target.value;
          change({ ...value, start, end: start > value.end ? start : value.end });
        }}/></label>
        <label>{t("projects.plan.baseEnd")}<input type="date" min={value.start} value={value.end}
          onChange={e => change({ ...value, end: e.target.value })}/></label>
      </div>
    </section>}
    {expanded.links && <section>
      <strong>{t("projects.plan.before")}</strong>
      <div className="pt-choices">{value.before.map(key => <button key={key} type="button" aria-pressed
        onClick={() => change({ ...value, before: value.before.filter(k => k !== key) })}><bdi>{tasks.get(key)}</bdi><X size={14}/></button>)}</div>
      {tasks.size ? <><input type="search" aria-label={t("projects.plan.before")} placeholder={t("projects.plan.find")}
        value={query} onChange={e => setQuery(e.target.value)}/>
        <div className="pt-options">{options.map(({ key, title }) => <button type="button" key={key}
          onClick={() => { change({ ...value, before: [...value.before, key] }); setQuery(""); }}><Plus size={14}/><bdi>{title}</bdi></button>)}
          {!options.length && !!query && <p>{t("projects.plan.noResults")}</p>}
        </div></> : <p>{t("projects.plan.need")}</p>}
    </section>}
    {expanded.marks && <section>
      <div className="psect-header">
        <strong>{t("projects.plan.chooseMark")}</strong>
        <button type="button" aria-expanded={creating} onClick={() => {
          if (creating) change({ ...value, title: "", date: "" });
          setCreating(!creating);
        }}>{creating ? t("workspace.cancel") : t("projects.plan.createMark")}</button>
      </div>
      {!!goal.plan?.milestones.length && <>
        <div className="pt-choices">{goal.plan.milestones.filter(mark => value.marks.includes(mark.id)).map(mark =>
          <button key={mark.id} type="button" aria-pressed onClick={() => change({ ...value, marks: value.marks.filter(id => id !== mark.id) })}>
            <bdi>{mark.title}</bdi><X size={14}/>
          </button>)}</div>
        <input type="search" aria-label={t("projects.plan.findMark")} placeholder={t("projects.plan.findMark")}
          value={markSearch} onChange={event => setMarkSearch(event.target.value)}/>
        <div className="pt-options">{goal.plan.milestones.filter(mark =>
          !value.marks.includes(mark.id) && mark.title.toLocaleLowerCase().includes(markSearch.trim().toLocaleLowerCase())).map(mark =>
          <button type="button" key={mark.id} onClick={() => { change({ ...value, marks: [...value.marks, mark.id] }); setMarkSearch(""); }}>
            <Plus size={14}/><bdi>{mark.title}</bdi><small>{mark.date}</small>
          </button>)}</div>
      </>}
      {creating && <div className="pt-times">
        <label>{t("projects.plan.name")}<input maxLength={240} placeholder={t("projects.plan.new")} value={value.title}
          onChange={e => change({ ...value, title: e.target.value })}/></label>
        <label>{t("projects.plan.date")}<input type="date" value={value.date} onChange={e => change({ ...value, date: e.target.value })}/></label>
      </div>}
    </section>}
    {invalidExtras(value) && <p className="pp-alert">{t("projects.plan.incomplete")}</p>}
  </div>;
}
