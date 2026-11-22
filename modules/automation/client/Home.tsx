import { useMemo, useState } from "react";
import { templateGoals, type FlowDocument, type FlowRunSummary, type FlowTemplate, type FlowView, type TemplateGoal } from "@open-workspace/automation-contracts";
import { flowDslVersion } from "@open-workspace/automation-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { CircleAlert, CirclePause, Play, Plus, Sparkles, Users } from "@open-workspace/client-core/ui/icons";
import { api, useLoaded } from "./api";

/*
 * Discover, My flows and Activity (FLW-001), after Workspace Studio's pages: describe a flow or start from a template
 * or from nothing; one's own flows and those shared, on or off, with their last runs; and the runs, newest first,
 * filtered by flow and state. The same parts make the app's pages and, smaller, the panel in every app's header.
 */

export const open = (hash: string) => { location.hash = hash; };

/** A new flow from nothing: a person runs it, and it has no steps yet. */
export const emptyFlow = (title: string): FlowDocument => ({ document: { dsl: flowDslVersion, namespace: "default", name: "flow", version: "1.0.0", title }, do: [] });

export function Discover({ compact }: { compact?: boolean }) {
  const t = useT();
  const [goal, setGoal] = useState<TemplateGoal | "all">("all");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const templates = useLoaded(() => api.templates(), []);
  const shown = (templates.value ?? []).filter((template) => goal === "all" || template.goal === goal);
  const act = async (work: () => Promise<FlowView>) => {
    setBusy(true); setProblem("");
    try { const flow = await work(); open(`#/flows/f/${flow.id}`); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  return <section className={`fl-discover ${compact ? "compact" : ""}`} aria-label={t("flows.nav.discover")}>
    {!compact && <h1>{t("flows.discover.title")}</h1>}
    <form className="fl-describe" onSubmit={(event) => { event.preventDefault(); if (description.trim()) void act(async () => (await api.draft(description.trim())).flow); }}>
      <label htmlFor={compact ? "fl-describe-panel" : "fl-describe"}><Sparkles size={18}/>{t("flows.discover.describe")}</label>
      <textarea id={compact ? "fl-describe-panel" : "fl-describe"} rows={compact ? 3 : 4} value={description} placeholder={t("flows.discover.describeHint")} onChange={(event) => setDescription(event.target.value)}/>
      <div className="fl-describe-actions">
        <span className="fl-field-hint">{t("flows.discover.describeNote")}</span>
        <button type="submit" className="fl-button primary" disabled={busy || !description.trim()}>{t("flows.discover.create")}</button>
      </div>
    </form>
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    <div className="fl-discover-row">
      <h2>{t("flows.discover.templates")}</h2>
      <button type="button" className="fl-button" disabled={busy} onClick={() => act(() => api.create(emptyFlow(t("flows.discover.untitled"))))}><Plus size={18}/>{t("flows.discover.scratch")}</button>
    </div>
    <div className="fl-goals" role="tablist" aria-label={t("flows.discover.goals")}>
      {(["all", ...templateGoals] as const).map((each) => <button key={each} type="button" role="tab" aria-selected={goal === each} className={goal === each ? "on" : ""} onClick={() => setGoal(each)}>{t(`flows.goal.${each}`)}</button>)}
    </div>
    {templates.error ? <p className="fl-error" role="alert">{errorText(templates.error)}</p> : <ul className="fl-templates">
      {shown.map((template) => <Template key={template.id} template={template} busy={busy} onUse={() => act(() => api.create(template.definition, template.name))}/>)}
    </ul>}
  </section>;
}

function Template({ template, busy, onUse }: { template: FlowTemplate; busy: boolean; onUse(): void }) {
  const t = useT();
  return <li className={`fl-template ${template.available ? "" : "unavailable"}`}>
    <h3>{template.name}</h3>
    <p>{template.description}</p>
    <span className="fl-template-goal">{t(`flows.goal.${template.goal}`)}</span>
    <button type="button" className="fl-button" disabled={busy || !template.available} title={template.available ? undefined : t("flows.discover.unavailable")}
      aria-label={t("flows.discover.use", { name: template.name })} onClick={onUse}>{t("flows.discover.useShort")}</button>
    {!template.available && <span className="fl-field-hint">{t("flows.discover.unavailable")}</span>}
  </li>;
}

/** What a flow's starter is, in a few words. */
export function starterLine(flow: FlowView, t: (id: string) => string) {
  const schedule = flow.definition.schedule as { on?: { one?: { with?: { type?: string } } } } | undefined;
  return schedule?.on?.one?.with?.type ?? t("flows.starter.manual");
}

export function MyFlows({ compact, me }: { compact?: boolean; me?: string }) {
  const t = useT();
  const locale = useLocale();
  const flows = useLoaded(() => api.flows(), []);
  const [problem, setProblem] = useState("");
  const [running, setRunning] = useState<FlowView>();
  const list = flows.value ?? [];
  const failing = list.filter((flow) => flow.failing || flow.paused);
  const toggle = async (flow: FlowView) => {
    setProblem("");
    try {
      if (flow.enabled) await api.turnOff(flow.id); else await api.turnOn(flow.id, flow.draftRevision);
      await flows.reload();
    } catch (error) { setProblem(errorText(error)); }
  };
  return <section className={`fl-mine ${compact ? "compact" : ""}`} aria-label={t("flows.nav.mine")}>
    {!compact && <div className="fl-discover-row"><h1>{t("flows.mine.title")}</h1>
      <button type="button" className="fl-button" onClick={() => api.create(emptyFlow(t("flows.discover.untitled"))).then((flow) => open(`#/flows/f/${flow.id}`), (error: unknown) => setProblem(errorText(error)))}><Plus size={18}/>{t("flows.discover.scratch")}</button></div>}
    {failing.map((flow) => <p key={flow.id} className="fl-notice" role="alert">
      {flow.paused ? <CirclePause size={18}/> : <CircleAlert size={18}/>}
      {flow.paused ? t("flows.mine.paused", { name: flow.name, reason: flow.paused.reason }) : t("flows.mine.failing", { name: flow.name, count: String(flow.failing!.runs), message: flow.failing!.error?.message ?? "" })}
      <a href={`#/flows/f/${flow.id}`}>{t("flows.mine.open")}</a>
    </p>)}
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    {flows.error ? <p className="fl-error" role="alert">{errorText(flows.error)}</p> : !flows.value ? <p className="fl-loading" role="status">{t("flows.loading")}</p>
      : !list.length ? <p className="fl-empty">{t("flows.mine.empty")}</p> : <table className="fl-table">
        <thead><tr><th>{t("flows.mine.name")}</th>{!compact && <th>{t("flows.mine.starter")}</th>}{!compact && <th>{t("flows.mine.lastRun")}</th>}<th>{t("flows.mine.on")}</th></tr></thead>
        <tbody>{list.map((flow) => {
          const manual = !flow.definition.schedule;
          return <tr key={flow.id}>
            <td><a href={`#/flows/f/${flow.id}`}>{flow.name}</a>{flow.shared && <span className="fl-shared" title={t("flows.mine.sharedBy", { name: flow.owner.name })}><Users size={14}/>{t("flows.mine.shared")}</span>}</td>
            {!compact && <td>{starterLine(flow, t)}</td>}
            {!compact && <td>{flow.lastRun ? <a href={`#/flows/r/${flow.lastRun.id}`} className={`fl-badge ${flow.lastRun.state}`}>{t(`flows.state.${flow.lastRun.state}`)} · {formatWhen(flow.lastRun.at, locale)}</a> : "—"}</td>}
            <td className="fl-row-actions">
              {manual && flow.enabled && flow.enabledBy?.id === me && <button type="button" className="fl-icon-button" aria-label={t("flows.mine.run", { name: flow.name })} title={t("flows.mine.run", { name: flow.name })} onClick={() => setRunning(flow)}><Play size={18}/></button>}
              <button type="button" role="switch" aria-checked={flow.enabled} aria-label={t("flows.mine.toggle", { name: flow.name })} className={`fl-switch small ${flow.enabled ? "on" : ""}`}
                disabled={!flow.canEdit} onClick={() => toggle(flow)}><span aria-hidden/></button>
            </td>
          </tr>;
        })}</tbody>
      </table>}
    {running && <RunValues flow={running} onClose={() => setRunning(undefined)}/>}
  </section>;
}

/** Asks for the values a manual flow needs and runs it (FLW-002). */
export function RunValues({ flow, onClose }: { flow: FlowView; onClose(): void }) {
  const t = useT();
  const schema = flow.definition.input?.schema?.document as { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | undefined;
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const submit = async () => {
    setProblem("");
    const typed = (key: string, value: string) => schema?.properties?.[key]?.type === "number" || schema?.properties?.[key]?.type === "integer" ? Number(value) : schema?.properties?.[key]?.type === "boolean" ? value === "true" : value;
    try {
      const started = await api.run({ id: flow.id, mode: "live", input: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "").map(([key, value]) => [key, typed(key, value)])) });
      onClose();
      open(`#/flows/r/${started.run}`);
    } catch (error) { setProblem(errorText(error)); }
  };
  return <form className="fl-run-values" aria-label={t("flows.mine.run", { name: flow.name })} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <h2>{t("flows.mine.run", { name: flow.name })}</h2>
    {Object.entries(schema?.properties ?? {}).map(([key, field]) => <div key={key} className="fl-field">
      <label htmlFor={`fl-run-${flow.id}-${key}`}>{key}{schema?.required?.includes(key) ? " *" : ""}</label>
      {field.description && <p className="fl-field-hint">{field.description}</p>}
      <input id={`fl-run-${flow.id}-${key}`} value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}/>
    </div>)}
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    <div className="fl-describe-actions"><button type="button" className="fl-button" onClick={onClose}>{t("flows.cancel")}</button><button type="submit" className="fl-button primary">{t("flows.mine.runNow")}</button></div>
  </form>;
}

const STATES = ["done", "failed", "waiting", "running", "queued", "cancelled", "suppressed"] as const;

export function Activity({ compact }: { compact?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [flow, setFlow] = useState("");
  const [state, setState] = useState("");
  const flows = useLoaded(() => api.flows(), []);
  const runs = useLoaded(() => api.runs({ ...(flow ? { flow } : {}), ...(state ? { state } : {}), limit: compact ? 20 : 100 }), [flow, state, compact]);
  const names = useMemo(() => new Map((flows.value ?? []).map((entry) => [entry.id, entry.name])), [flows.value]);
  const row = (run: FlowRunSummary) => <tr key={run.id}>
    <td><a href={`#/flows/r/${run.id}`}>{run.name ?? names.get(run.flow) ?? t("flows.activity.deleted")}</a>{run.mode === "test" && <span className="fl-shared">{t("flows.run.test")}</span>}</td>
    <td><span className={`fl-badge ${run.state}`}>{t(`flows.state.${run.state}`)}</span>{run.error && !compact && <span className="fl-run-error">{run.error.message}</span>}</td>
    {!compact && <td>{run.actor?.name ?? ""}</td>}
    <td>{formatWhen(run.at, locale)}</td>
  </tr>;
  return <section className={`fl-activity ${compact ? "compact" : ""}`} aria-label={t("flows.nav.activity")}>
    {!compact && <h1>{t("flows.activity.title")}</h1>}
    <div className="fl-filters">
      <select aria-label={t("flows.activity.flow")} value={flow} onChange={(event) => setFlow(event.target.value)}>
        <option value="">{t("flows.activity.allFlows")}</option>
        {(flows.value ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
      <select aria-label={t("flows.activity.state")} value={state} onChange={(event) => setState(event.target.value)}>
        <option value="">{t("flows.activity.allStates")}</option>
        {STATES.map((each) => <option key={each} value={each}>{t(`flows.state.${each}`)}</option>)}
      </select>
    </div>
    {runs.error ? <p className="fl-error" role="alert">{errorText(runs.error)}</p> : !runs.value ? <p className="fl-loading" role="status">{t("flows.loading")}</p>
      : !runs.value.length ? <p className="fl-empty">{t("flows.activity.empty")}</p> : <table className="fl-table">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.activity.state")}</th>{!compact && <th>{t("flows.activity.as")}</th>}<th>{t("flows.activity.when")}</th></tr></thead>
        <tbody>{runs.value.map(row)}</tbody>
      </table>}
  </section>;
}
