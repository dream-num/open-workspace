import { useCallback, useEffect, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { useT } from "@open-workspace/client-core/i18n";
import { Check, CircleAlert, ExternalLink, Play, ProgressActivity, Settings, StopCircle, Undo2, X } from "@open-workspace/client-core/ui/icons";
import { CALENDAR_EVENT_RESOURCE, type ActivityView, type FailureView, type ProposalView } from "@open-workspace/copilot-contracts";
import type { ResourceRef } from "@open-workspace/core/resource";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { useAgent } from "./agent-store";
import { AgentFaceView, type FaceState } from "./face";
import { useActivity, useProposals, useWorkStatus } from "./work-store";
import "./copilot.css";

/*
 * The Agent page (WA2; WSA-016, WSA-017, WAT-19, WAT-20): whether the person's agent is working, paused, out of budget
 * or stopped and why, what it is doing now, the proposals waiting for its person, what it did with undo, what it made,
 * what failed with what to do about it, today's spending against its budget, and where its settings are. There is no
 * Google page to follow; the list of what it did follows Workspace Studio's Activity (docs/ui/copilot.md, "The agent").
 */

const faceOf: Record<string, FaceState> = { working: "working", stopped: "blocked", outOfBudget: "blocked", notConfigured: "blocked", suspended: "blocked", off: "idle", idle: "idle", outsideHours: "idle" };

/** Where something the agent made lives, to open it there. */
export function hrefOf(resource: ResourceRef | undefined): string | undefined {
  if (!resource) return undefined;
  if (resource.type === FILE_RESOURCE) return `/d/${encodeURIComponent(resource.id)}`;
  if (resource.type === CALENDAR_EVENT_RESOURCE) return "#/calendar";
  // A flow the agent decided about opens in Flows (WA4).
  if (resource.type === "automation.flow") return `#/flows/f/${encodeURIComponent(resource.id)}`;
  return undefined;
}

/** A flow's approval addressed to the person, as automation.decision.list answers it: enough to name the flow. */
interface Asked { flow: string; name?: string }

/**
 * The person's own rule of which flows' approvals their agent gives for them (WA4, WSA-029): the flows that asked
 * them, and every flow. The agent's answer says it was the agent's; the organization's rules still hold.
 */
function ApprovalRule() {
  const t = useT();
  const [rule, setRule] = useState<{ flows: string[]; version: number }>();
  const [asked, setAsked] = useState<Asked[]>([]);
  const [problem, setProblem] = useState("");
  const load = useCallback(async () => {
    setRule(await callCapability<{ flows: string[]; version: number }>("copilot.approvals.get").catch(() => undefined));
    const found = await Promise.all((["pending", "approved", "declined"] as const).map((state) => callCapability<Asked[]>("automation.decision.list", { state, limit: 50 }).catch(() => [] as Asked[])));
    const flows = new Map<string, Asked>();
    for (const entry of found.flat()) if (!flows.has(entry.flow)) flows.set(entry.flow, entry);
    setAsked([...flows.values()]);
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (!rule) return null;
  const choose = async (flows: string[]) => {
    setProblem("");
    try { setRule(await callCapability<{ flows: string[]; version: number }>("copilot.approvals.set", { flows, expectedVersion: rule.version })); } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
      await load();
    }
  };
  const every = rule.flows.includes("*");
  const named: Asked[] = [...asked, ...rule.flows.filter((flow) => flow !== "*" && !asked.some((entry) => entry.flow === flow)).map((flow) => ({ flow }))];
  return <fieldset className="ag-approvals">
    <legend className="ag-text">{t("copilot.work.approvals")}</legend>
    <p className="ag-detail">{t("copilot.work.approvalsLead")}</p>
    <label className="ag-check"><input type="checkbox" checked={every} onChange={(event) => void choose(event.target.checked ? ["*"] : [])}/>{t("copilot.work.approvalsEvery")}</label>
    {!every && named.map((entry) => <label key={entry.flow} className="ag-check">
      <input type="checkbox" checked={rule.flows.includes(entry.flow)} onChange={(event) => void choose(event.target.checked ? [...rule.flows, entry.flow] : rule.flows.filter((flow) => flow !== entry.flow))}/>
      {entry.name ?? entry.flow}
    </label>)}
    {!every && !named.length && <p className="ag-empty">{t("copilot.work.approvalsNone")}</p>}
    {problem && <p className="cp-error" role="alert">{problem}</p>}
  </fieldset>;
}

export default function AgentPage({ app }: AppPageProps) {
  const t = useT();
  const { agent } = useAgent();
  const { status, error, load } = useWorkStatus();
  const { proposals, load: loadProposals } = useProposals();
  const { activity, load: loadActivity } = useActivity();
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const act = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key); setProblem("");
    try { await work(); } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
    setBusy("");
    await Promise.all([load(), loadProposals(), loadActivity()]);
  };
  const time = (at: number) => new Date(at).toLocaleString();
  const waiting = (proposals ?? []).filter((proposal) => proposal.state === "waiting");

  return <div className="cp-page ag-page">
    <ProductBar app={app}/>
    <main className="ag-main" aria-label={t("copilot.work.title")}>
      {status === undefined && <p role="status">{t("copilot.loading")}</p>}
      {status === null && <p className="cp-error" role="alert">{error || t("copilot.work.noAgent")}</p>}
      {status && <>
        <header className="ag-head">
          {agent && <AgentFaceView face={agent.face} seed={agent.id} size={56} state={faceOf[status.state] ?? "idle"} label={agent.label} still={status.state === "stopped" || status.state === "suspended"}/>}
          <div className="ag-who">
            <h1 className="ag-name">{status.agent.label}</h1>
            <p className="ag-state" data-state={status.state}>
              <span className="ag-chip">{t(`copilot.work.state.${status.state}`)}</span>
              <span className="ag-reason">{t(`copilot.work.reason.${status.state}`, { name: status.agent.name })}</span>
            </p>
          </div>
          <div className="ag-actions">
            {status.state === "stopped"
              ? <button type="button" className="secondary" disabled={busy !== ""} onClick={() => act("resume", () => callCapability("copilot.agent.resume"))}><Play size={18}/>{t("copilot.work.resume")}</button>
              : <>
                <button type="button" className="secondary" disabled={busy !== "" || !status.proactive.on || status.state === "notConfigured"} onClick={() => act("wake", () => callCapability("copilot.agent.wake"))}>{t("copilot.work.checkNow")}</button>
                <button type="button" className="secondary ag-stop" disabled={busy !== ""} onClick={() => act("stop", () => callCapability("copilot.agent.stop"))}><StopCircle size={18}/>{t("copilot.work.stop")}</button>
              </>}
            <a className="cp-icon" href="#/copilot" aria-label={t("copilot.work.settings")} title={t("copilot.work.settings")}><Settings size={20}/></a>
          </div>
        </header>
        {problem && <p className="cp-error" role="alert">{problem}</p>}

        <section className="ag-section" aria-labelledby="ag-now">
          <h2 id="ag-now">{t("copilot.work.now")}</h2>
          {status.current.length
            ? <ul className="ag-list">{status.current.map((work) => <li key={work.run} className="ag-row"><ProgressActivity size={18} className="cp-spin"/><span className="ag-text">{work.prompt}</span><span className="ag-time">{time(work.startedAt)}</span></li>)}</ul>
            : <p className="ag-empty">{t("copilot.work.nothingNow")}</p>}
        </section>

        <section className="ag-section" aria-labelledby="ag-proposals">
          <h2 id="ag-proposals">{t("copilot.work.proposals")}{waiting.length > 0 && <span className="ag-count">{waiting.length}</span>}</h2>
          {waiting.length
            ? <ul className="ag-list">{waiting.map((proposal) => <Proposal key={proposal.id} proposal={proposal} busy={busy !== ""}
              onAccept={() => act(proposal.id, () => callCapability("copilot.proposal.accept", { id: proposal.id }))}
              onDecline={() => act(proposal.id, () => callCapability("copilot.proposal.decline", { id: proposal.id }))}/>)}</ul>
            : <p className="ag-empty">{t("copilot.work.noProposals")}</p>}
        </section>

        {status.failures.length > 0 && <section className="ag-section" aria-labelledby="ag-failures">
          <h2 id="ag-failures">{t("copilot.work.failures")}</h2>
          <ul className="ag-list">{status.failures.map((failure) => <Failure key={failure.id} failure={failure} name={status.agent.name}/>)}</ul>
        </section>}

        <section className="ag-section" aria-labelledby="ag-activity">
          <h2 id="ag-activity">{t("copilot.work.activity")}</h2>
          {activity?.length
            ? <ul className="ag-list">{activity.map((entry) => <Activity key={entry.id} entry={entry} busy={busy !== ""} onUndo={() => act(entry.id, () => callCapability("copilot.activity.undo", { id: entry.id }))}/>)}</ul>
            : <p className="ag-empty">{t("copilot.work.noActivity")}</p>}
        </section>

        <section className="ag-section" aria-labelledby="ag-outputs">
          <h2 id="ag-outputs">{t("copilot.work.outputs")}</h2>
          {status.outputs.length
            ? <ul className="ag-list">{status.outputs.map((entry) => <li key={entry.id} className="ag-row">
              <span className="ag-text">{entry.title}</span>
              {hrefOf(entry.resource) && <a className="ag-link" href={hrefOf(entry.resource)}><ExternalLink size={16}/>{t("copilot.work.open")}</a>}
            </li>)}</ul>
            : <p className="ag-empty">{t("copilot.work.noOutputs")}</p>}
        </section>

        <section className="ag-section" aria-labelledby="ag-budget">
          <h2 id="ag-budget">{t("copilot.work.budget")}</h2>
          <p className="ag-text">{t("copilot.work.budgetUsed", { used: status.budget.used, limit: status.budget.limit })}</p>
          <div className="ag-meter" role="meter" aria-label={t("copilot.work.budget")} aria-valuemin={0} aria-valuemax={status.budget.limit} aria-valuenow={status.budget.used}>
            <span style={{ width: `${status.budget.limit ? Math.min(100, Math.round(status.budget.used / status.budget.limit * 100)) : 100}%` }}/>
          </div>
        </section>

        <section className="ag-section" aria-labelledby="ag-settings">
          <h2 id="ag-settings">{t("copilot.work.settingsTitle")}</h2>
          <p className="ag-text">{t(status.proactive.on ? "copilot.work.proactiveOn" : "copilot.work.proactiveOff")}</p>
          <p className="ag-text">{t(status.hours.source === "calendar" ? "copilot.work.hoursCalendar" : "copilot.work.hoursDefault", {
            hours: status.hours.hours.map((segment) => `${segment.start}–${segment.end}`).join(", "), zone: status.hours.timeZone,
          })}</p>
          <ApprovalRule/>
          <a className="ag-link" href="#/copilot">{t("copilot.work.settings")}</a>
        </section>
      </>}
    </main>
  </div>;
}

function Proposal({ proposal, busy, onAccept, onDecline }: { proposal: ProposalView; busy: boolean; onAccept: () => void; onDecline: () => void }) {
  const t = useT();
  return <li className="ag-row ag-proposal" data-capability={proposal.capability}>
    <div className="ag-text">
      <strong>{proposal.title}</strong>
      {proposal.to.length > 0 && <span className="ag-detail">{t("copilot.work.to", { to: proposal.to.join(", ") })}</span>}
      <span className="ag-detail">{proposal.why}</span>
    </div>
    <div className="ag-buttons">
      <button type="button" className="primary" disabled={busy} onClick={onAccept}><Check size={18}/>{t("copilot.work.accept")}</button>
      <button type="button" className="secondary" disabled={busy} onClick={onDecline}><X size={18}/>{t("copilot.work.decline")}</button>
    </div>
  </li>;
}

function Activity({ entry, busy, onUndo }: { entry: ActivityView; busy: boolean; onUndo: () => void }) {
  const t = useT();
  const link = hrefOf(entry.resource);
  return <li className="ag-row" data-outcome={entry.outcome}>
    <div className="ag-text">
      <strong>{entry.title}</strong>
      <span className="ag-detail">{t(`copilot.work.source.${entry.source.kind}`)}{entry.reason && (entry.outcome !== "done" || entry.sources?.length) ? ` · ${entry.reason}` : ""}</span>
      {Boolean(entry.sources?.length) && <span className="ag-detail">{t("copilot.work.sources", { count: String(entry.sources!.length) })}</span>}
    </div>
    <span className="ag-chip" data-outcome={entry.undoneAt ? "undone" : entry.outcome}>{t(entry.undoneAt ? "copilot.work.undone" : `copilot.work.outcome.${entry.outcome}`)}</span>
    <span className="ag-time">{new Date(entry.at).toLocaleString()}</span>
    {link && !entry.undoneAt && <a className="ag-link" href={link}><ExternalLink size={16}/>{t("copilot.work.open")}</a>}
    {entry.undo.available && !entry.undoneAt && <button type="button" className="secondary" disabled={busy} onClick={onUndo}><Undo2 size={18}/>{t("copilot.work.undo")}</button>}
  </li>;
}

function Failure({ failure, name }: { failure: FailureView; name: string }) {
  const t = useT();
  const access = failure.action?.kind === "requestAccess" ? hrefOf(failure.action.resource) : undefined;
  return <li className="ag-row ag-failure">
    <CircleAlert size={18}/>
    <div className="ag-text">
      <strong>{t(`copilot.work.failure.${failure.kind}`, { name, subject: failure.subject ?? "" })}</strong>
      <span className="ag-detail">{t("copilot.work.failureCount", { count: failure.count })}{failure.paused ? ` · ${t("copilot.work.paused")}` : ""}</span>
    </div>
    {access && <a className="primary ag-button" href={access}>{t("copilot.work.askAccess")}</a>}
    {failure.action?.kind === "tellAdministrator" && <span className="ag-detail">{t("copilot.work.tellAdministrator")}</span>}
  </li>;
}
