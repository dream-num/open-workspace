import { useMemo, useState } from "react";
import type { FlowFunction, FlowRunError, FlowRunStep, FlowRunView, FlowStarter, FlowView } from "@open-workspace/automation-contracts";
import type { DataSyncStepSummary } from "@open-workspace/automation-contracts/data-sync";
import { useSession } from "@open-workspace/client-core/account";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { formatWhen } from "@open-workspace/client-core/model";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft, Check, Play, RotateCw, X } from "@open-workspace/client-core/ui/icons";
import { api, finished, useAutomationAdminPrivileges, useLoaded, usePolling } from "./api";
import { failureMessage } from "./labels";
import { Chart, STARTER } from "./Chart";
import { TraceTimelinePanel } from "./TraceTimelinePanel";

/*
 * A run as its flowchart (FLW-031): each card with its state, what went in and came out, how long it took; a Check
 * if with the path it took; a failed step with what failed, why and what fixes it, in words a person can act on,
 * with the button that does it (FLW-032). What went in and out is shown only to whom the run ran as.
 */

/** A run's steps by the card they belong to. */
export const stepsByPointer = (run?: FlowRunView) => {
  const map = new Map<string, FlowRunStep[]>();
  for (const step of run?.steps ?? []) map.set(step.pointer, [...map.get(step.pointer) ?? [], step]);
  return map;
};

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** What a failure means for a person, by its code: the page says it in their language (FLW-032). */
export function hintText({ code, detail }: FlowRunError, actor: string, t: (id: string, params?: Record<string, string>) => string) {
  if (detail === "skill_off") return t("flows.skills.reselect");
  if (detail === "skills_unavailable") return t("flows.skills.remove");
  const known = ["forbidden", "not_found", "not_enabled", "not_configured", "unavailable", "rate_limited", "invalid_input", "precondition_failed", "unauthenticated", "conflict"];
  return t(`flows.hint.${known.includes(code) ? code : "other"}`, { name: actor });
}

/** A data-sync step's summary (BP52 section 4.2): counts + at most 20 sample rows, never bulk data. */
function dataSyncSummaryOf(output: unknown): DataSyncStepSummary | undefined {
  const given = output as Partial<DataSyncStepSummary> | null | undefined;
  if (!given || typeof given !== "object") return undefined;
  if (typeof given.rowCount !== "number" || !Array.isArray(given.columnNames) || !Array.isArray(given.sampleRows)) return undefined;
  return given as DataSyncStepSummary;
}
export function decisionOf(output: unknown): { decision: boolean; reason: string } | undefined {
  const given = output as { decision?: unknown; reason?: unknown } | null | undefined;
  return given && typeof given === "object" && typeof given.decision === "boolean" && typeof given.reason === "string" ? { decision: given.decision, reason: given.reason } : undefined;
}

/** The selected card of a run: its state, what went in and out, and what to do when it failed or waits. */
export function StepDetail({ run, pointer, onChanged, mine }: { run: FlowRunView; pointer: string; onChanged(): void; mine: boolean }) {
  const t = useT();
  const locale = useLocale();
  // An administrator who reads a run that waits for approval answers it where they are (AGF-015).
  const { canManageFlows: administrator } = useAutomationAdminPrivileges();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const steps = run.steps.filter((step) => step.pointer === pointer);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true); setFailure("");
    try { await work(); onChanged(); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  if (pointer === STARTER) {
    return <div className="fl-panel-form"><div className="fl-panel-head"><h2>{t("flows.chart.starter")}</h2></div>
      <p className="fl-panel-lead">{run.event ? t("flows.run.startedByEvent") : t("flows.run.startedByPerson", { name: run.actor?.name ?? "" })}</p></div>;
  }
  if (!steps.length) return <div className="fl-panel-form"><p className="fl-panel-empty">{t(finished(run.state) ? "flows.run.notReached" : "flows.run.notYet")}</p></div>;
  return <div className="fl-panel-form">
    {steps.map((step, index) => <section key={index} className="fl-step-detail" aria-label={step.name ?? pointer}>
      <div className="fl-panel-head"><h2>{step.name}{step.iteration ? ` · ${t("flows.run.iteration", { number: step.iteration.map((value) => String(value + 1)).join(".") })}` : ""}</h2>
        <span className={`fl-badge ${step.preview ? "preview" : step.confirm ? "confirm" : step.state}`}>{t(`flows.state.${step.preview && step.state === "done" ? "preview" : step.confirm && step.state === "waiting" ? "confirm" : step.state}`)}</span></div>
      <p className="fl-panel-lead">{t("flows.run.attempt", { count: String(step.attempt) })}{step.durationMs !== undefined ? ` · ${t("flows.run.took", { ms: String(step.durationMs) })}` : ""}{step.path ? ` · ${t("flows.run.path", { name: step.path })}` : ""}</p>
      {step.error && <div className="fl-failure" role="alert">
        <p className="fl-failure-message">{failureMessage(step.error, t)}</p>
        <p>{hintText(step.error, run.actor?.name ?? "", t)}</p>
        {run.state === "failed" && mine && <button type="button" className="fl-button primary" disabled={busy} onClick={() => act(() => api.resume(run.id))}><RotateCw size={16}/>{t("flows.run.resume")}</button>}
      </div>}
      {step.confirm && step.state === "waiting" && mine && <div className="fl-confirm" role="alert">
        <p>{t("flows.run.confirmLead")}</p>
        <button type="button" className="fl-button primary" disabled={busy} onClick={() => act(() => api.resume(run.id, [pointer]))}><Play size={16}/>{t("flows.run.confirm")}</button>
      </div>}
      {step.waiting && step.state === "waiting" && <div className="fl-waiting" role="status">
        <p className="fl-failure-message">{step.waiting.reason}</p>
        <p>{step.waiting.for === "approval" ? t("flows.run.waitsApproval") : t("flows.run.waitsCallback", { when: step.waiting.until ? formatWhen(step.waiting.until, locale) : "" })}</p>
        {step.waiting.for === "approval" && step.waiting.approval && administrator && <div className="fl-waiting-actions">
          <button type="button" className="fl-button primary" disabled={busy} onClick={() => act(() => api.decide(step.waiting!.approval!, "approve"))}><Check size={16}/>{t("flows.connections.approve")}</button>
          <button type="button" className="fl-button" disabled={busy} onClick={() => act(() => api.decide(step.waiting!.approval!, "decline"))}><X size={16}/>{t("flows.connections.decline")}</button>
        </div>}
      </div>}
      {step.awaiting && step.state === "waiting" && <Awaiting run={run} awaiting={step.awaiting} busy={busy} act={act}/>}
      {mine && decisionOf(step.outputValue) && <div className="fl-decision" role="note">
        <p className="fl-failure-message">{t(decisionOf(step.outputValue)!.decision ? "flows.run.decidedYes" : "flows.run.decidedNo")}</p>
        <p>{decisionOf(step.outputValue)!.reason}</p>
      </div>}
      {mine && dataSyncSummaryOf(step.outputValue) && (() => {
        const summary = dataSyncSummaryOf(step.outputValue)!;
        return <div className="fl-ds-run-summary" role="region" aria-label={t("flows.datasync.runSummaryTitle")}>
          <p className="fl-ds-run-meta">
            <strong>{t("flows.datasync.runCounts", { total: String(summary.rowCount), sample: String(summary.sampleRows.length) })}</strong>
            {summary.appliedLabelName && <span className="fl-badge">{t("flows.datasync.labelApplied", { name: summary.appliedLabelName })}</span>}
          </p>
          {summary.columnNames.length > 0 && summary.sampleRows.length > 0 && <div className="fl-ds-table-wrap">
            <table className="fl-table fl-ds-sample-table">
              <thead><tr>{summary.columnNames.map((col) => <th key={col}>{col}</th>)}</tr></thead>
              <tbody>{summary.sampleRows.slice(0, 20).map((row, idx) => <tr key={idx}>
                {summary.columnNames.map((col) => <td key={col}>{row[col] === null || row[col] === undefined ? "" : typeof row[col] === "object" ? JSON.stringify(row[col]) : String(row[col])}</td>)}
              </tr>)}</tbody>
            </table>
          </div>}
        </div>;
      })()}
      {mine && step.inputValue !== undefined && <><h3>{t("flows.run.input")}</h3><pre className="fl-json" aria-label={t("flows.run.input")}>{json(step.inputValue)}</pre></>}
      {mine && step.outputValue !== undefined && <><h3>{t("flows.run.output")}</h3><pre className="fl-json" aria-label={t("flows.run.output")}>{json(step.outputValue)}</pre></>}
      {!mine && (step.input || step.output) && <p className="fl-field-hint">{t("flows.run.notYours", { name: run.actor?.name ?? "" })}</p>}
    </section>)}
    {failure && <p className="fl-error" role="alert">{failure}</p>}
  </div>;
}

/**
 * What a step of a durable run waits for (F3): a time, an event, or people's decision. Someone the decision names
 * answers it here, as `automation.decision.answer` does for programs.
 */
function Awaiting({ run, awaiting, busy, act }: { run: FlowRunView; awaiting: NonNullable<FlowRunStep["awaiting"]>; busy: boolean; act(work: () => Promise<unknown>): void }) {
  const t = useT();
  const locale = useLocale();
  const me = useSession()?.principal?.user?.id;
  const until = awaiting.until ? formatWhen(awaiting.until, locale) : "";
  const line = awaiting.for === "time" ? t("flows.run.waitsTime", { when: until })
    : awaiting.for === "event" ? t("flows.run.waitsEvent", { event: awaiting.event ?? "", when: until })
    : t("flows.run.waitsDecision", { names: (awaiting.approvers ?? []).map((entry) => entry.name ?? entry.id).join(", "), when: until });
  const mayAnswer = awaiting.for === "decision" && awaiting.decision && (awaiting.approvers ?? []).some((entry) => entry.id === me) && run.state === "waiting";
  return <div className="fl-waiting" role="status">
    <p className="fl-failure-message">{t(`flows.run.awaiting.${awaiting.for}`)}</p>
    <p>{line}</p>
    {mayAnswer && <div className="fl-waiting-actions">
      <button type="button" className="fl-button primary" disabled={busy} onClick={() => act(() => api.answer(awaiting.decision!, true))}><Check size={16}/>{t("flows.decision.approve")}</button>
      <button type="button" className="fl-button" disabled={busy} onClick={() => act(() => api.answer(awaiting.decision!, false))}><X size={16}/>{t("flows.decision.decline")}</button>
    </div>}
  </div>;
}

/** A run's header: its state, when, whom it ran as, and cancelling it while it goes. */
export function RunSummary({ run, flow, mine, onChanged }: { run: FlowRunView; flow?: FlowView; mine: boolean; onChanged(): void }) {
  const t = useT();
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const cancel = async () => {
    setBusy(true); setFailure("");
    try { await api.cancel(run.id); onChanged(); }
    catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  };
  return <div className="fl-run-summary" role="status">
    <span className={`fl-badge ${run.state}`}>{t(`flows.state.${run.state}`)}</span>
    <span>{run.mode === "test" ? t("flows.run.test") : t("flows.run.live")}</span>
    <span>{formatWhen(run.at, locale)}</span>
    {run.actor && <span>{t("flows.run.as", { name: run.actor.name })}</span>}
    {flow && <span>{run.revision === flow.activeRevision ? t("flows.run.activeRevision") : t("flows.run.revision", { when: formatWhen(run.revision, locale) })}</span>}
    {run.error && <span className="fl-run-error">{failureMessage(run.error, t)}</span>}
    {run.state === "waiting" && run.reason && <span className="fl-run-note">{run.reason}</span>}
    {!finished(run.state) && (mine || flow?.canEdit) && <button type="button" className="fl-text-button" disabled={busy} onClick={cancel}><X size={16}/>{t("flows.run.cancel")}</button>}
    {failure && <span className="fl-error" role="alert">{failure}</span>}
  </div>;
}

/** `#/flows/r/<id>`: a run on its own page, from Activity. */
export function RunPage({ id, functions, starters, me }: { id: string; functions: Map<string, FlowFunction>; starters: FlowStarter[]; me?: string }) {
  const t = useT();
  const run = useLoaded(() => api.getRun(id), [id]);
  const flow = useLoaded(() => run.value ? api.flow(run.value.flow).catch(() => undefined) : Promise.resolve(undefined), [run.value?.flow]);
  const revision = useLoaded(() => run.value ? fetchRevision(run.value.flow, run.value.revision) : Promise.resolve(undefined), [run.value?.flow, run.value?.revision]);
  const [selected, setSelected] = useState<string>();
  usePolling(Boolean(run.value && !finished(run.value.state) && run.value.state !== "waiting"), run.reload);
  // A run that waits for an administrator or for an outside service goes on by itself: the page looks again, less often.
  usePolling(Boolean(run.value?.state === "waiting" && run.value.steps.some((step) => step.waiting || step.awaiting)), run.reload, 3000);
  const steps = useMemo(() => stepsByPointer(run.value), [run.value]);
  const firstFailed = run.value?.steps.find((step) => step.state === "failed" || (step.state === "waiting" && (step.confirm || step.waiting || step.awaiting)))?.pointer;
  const shown = selected ?? firstFailed;
  if (run.error) return <p className="fl-error" role="alert">{run.error instanceof CapabilityRefusal ? run.error.message : errorText(run.error)}</p>;
  if (!run.value) return <LoadingBar label={t("flows.loading")}/>;
  const definition = revision.value;
  return <div className="fl-run-page">
    <div className="fl-run-head">
      <a className="fl-back" href="#/flows/activity" aria-label={t("flows.nav.activity")}><ArrowLeft size={20}/></a>
      <h1>{flow.value?.name ?? run.value.name ?? t("flows.run.title")}</h1>
      {flow.value && <a className="fl-text-button" href={`#/flows/f/${flow.value.id}`}>{t("flows.run.openFlow")}</a>}
    </div>
    <RunSummary run={run.value} flow={flow.value} mine={Boolean(me && run.value.actor?.id === me)} onChanged={() => void run.reload()}/>
    <div className="fl-editor-body">
      <div className="fl-canvas">{definition
        ? <Chart definition={definition} functions={functions} starters={starters} steps={steps} ended={finished(run.value.state)} selected={shown} onSelect={setSelected}/>
        : <ol className="fl-seq" aria-label={t("flows.chart.steps")}>{run.value.steps.map((step) => <li key={`${step.pointer}${step.iteration?.join(".") ?? ""}`}>
          <button type="button" className="fl-card-main" onClick={() => setSelected(step.pointer)}>{step.name} · {t(`flows.state.${step.state}`)}</button></li>)}</ol>}</div>
      <aside className="fl-side" aria-label={t("flows.run.details")}>
        {shown ? <StepDetail run={run.value} pointer={shown} mine={run.value.actor?.id === me} onChanged={() => void run.reload()}/> : <p className="fl-panel-empty">{t("flows.run.pick")}</p>}
      </aside>
    </div>
    <TraceTimelinePanel flowRunId={run.value.id} compact/>
  </div>;
}

const fetchRevision = (flow: string, revision: number) => api.flowAt(flow, revision).then((found) => found.definition, () => undefined);
