import { displayMoney } from "@open-workspace/client-core/localization";
import { displayDateTime } from "@open-workspace/client-core/model";
import { lazy, useCallback, useEffect, useState } from "react";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { callCapability, capabilityLabel } from "@open-workspace/client-core/capabilities";
import { FlowReview } from "./FlowReview";
import { DailyReport } from "./DailyReport";
import { PendingChangesPanel, usePendingChanges } from "./PendingChangesPanel";
import { ScheduledActions } from "./ScheduledActions";
import { ProductBar } from "@open-workspace/client-core/home/bar";
import { repeatIntervalLabel } from "@open-workspace/intl/recurrence";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { Check, CircleAlert, CirclePause, Workflow, ExternalLink, Play, ProgressActivity, Settings, StopCircle, X } from "@open-workspace/client-core/ui/icons";
import { CALENDAR_EVENT_RESOURCE, type FailureView, type WakePreview } from "@open-workspace/copilot-contracts";
import { pendingChangeCapabilities } from "@open-workspace/core/pending-changes";
import { requestOperations, requestPage, type WorkspaceRequest } from "@open-workspace/core/request";
import type { ResourceRef } from "@open-workspace/core/resource";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { useAgent } from "./agent-store";
import { AgentFaceView, type FaceState } from "./face";
import { useAsked, useWorkStatus } from "./work-store";
import "./copilot.css";

/*
 * The Agent page (WA2; WSA-016, WSA-017, WAT-19, WAT-20): whether the person's agent is working, paused, out of budget
 * or stopped and why, what it is doing now, the proposals waiting for its person, what it made, what failed with what
 * to do about it, today's spending against its budget, and where its settings are. What it did, with undo, is in My
 * agents, the identity module's page for every agent of the person's (AGP-040), which this page links to. There is no
 * Google page to follow (docs/ui/copilot.md, "The agent").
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

const PrivateConversation = lazy(() => import("./PrivateConversation"));

function PersonalWakeCadence({ onSaved }: { onSaved: () => void }) {
  const t = useT();
  type WakeState = {
    effectiveSchedule: string;
    effectiveMinutes: number;
    source: string;
    ownMinutes?: number;
    ownVersion: number;
    minMinutes: number;
    minSource: string;
    locked?: { by: string; reason: string };
  };
  const [state, setState] = useState<WakeState>();
  const [minutes, setMinutes] = useState("10");
  const [preview, setPreview] = useState<WakePreview>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");

  const load = useCallback(async () => {
    const res = await callCapability<WakeState>("copilot.wake.get").catch(() => undefined);
    if (res) {
      setState(res);
      setMinutes(String(res.ownMinutes ?? res.effectiveMinutes));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const parsed = Number(minutes);
  useEffect(() => {
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) { setPreview(undefined); return; }
    let cancelled = false;
    void callCapability<WakePreview>("copilot.wake.preview", { scope: "person", wakeMinutes: parsed })
      .then((res) => { if (!cancelled) setPreview(res); }, () => { if (!cancelled) setPreview(undefined); });
    return () => { cancelled = true; };
  }, [parsed]);

  if (!state) return null;

  async function save(nextMinutes: number | null) {
    if (!state) return;
    setSaving(true);
    setProblem("");
    setNotice("");
    try {
      const updated = await callCapability<WakeState>("copilot.wake.set", {
        wakeMinutes: nextMinutes,
        expectedVersion: state.ownVersion,
      });
      setState(updated);
      setMinutes(String(updated.ownMinutes ?? updated.effectiveMinutes));
      setNotice(t("copilot.work.cadenceSaved"));
      onSaved();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return <div className="ag-cadence" data-testid="personal-wake-cadence">
    <h3>{t("copilot.work.cadenceTitle")}</h3>
    <p className="ag-detail">
      {t("copilot.work.cadenceFloor", { min: state.minMinutes, source: state.source })}
      {state.locked ? ` · ${t("copilot.profile.locked", { reason: state.locked.reason })}` : ""}
    </p>
    <div className="ag-buttons">
      <label className="ag-text">
        {t("copilot.work.cadenceInterval")}
        <input
          type="number"
          min={1}
          max={1440}
          value={minutes}
          disabled={saving || Boolean(state.locked)}
          onChange={(event) => setMinutes(event.target.value)}
        />
      </label>
      <Button
        variant="outlined"
        disabled={saving || Boolean(state.locked) || !Number.isInteger(parsed) || parsed < 1 || parsed > 1440}
        onClick={() => void save(parsed)}
      >
        {t("copilot.profile.save")}
      </Button>
      {state.ownMinutes !== undefined && !state.locked && (
        <Button variant="outlined" disabled={saving} onClick={() => void save(null)}>
          {t("copilot.work.cadenceReset")}
        </Button>
      )}
    </div>
    {preview && <p className="ag-detail" data-testid="personal-wake-preview">
      {t("copilot.work.cadencePreview", {
        wakes: preview.totalWakesPerMonth,
        spend: displayMoney(preview.estimatedMonthlySpendUsd, "USD"),
      })}
    </p>}
    {notice && <p className="cp-bp-ok" role="status">{notice}</p>}
    {problem && <p className="cp-error" role="alert">{problem}</p>}
  </div>;
}

function MeetingPreparation() {
  const t = useT();
  type Setting = { enabled: boolean; allowed: boolean; version: number; lightweight: boolean; formatVersion: number };
  const [setting, setSetting] = useState<Setting>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => { void callCapability<Setting>("copilot.meetingprep.settings").then(setSetting, () => {}); }, []);
  if (!setting) return null;
  async function choose(enabled: boolean, format = false) {
    setSaving(true); setProblem("");
    try {
      setSetting(format ? await callCapability<Setting>("copilot.meetingprep.format", { lightweight: enabled, expectedVersion: setting!.formatVersion })
        : await callCapability<Setting>("copilot.meetingprep.configure", { enabled, expectedVersion: setting!.version }));
    }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  }
  return <div><label className="ag-check"><input type="checkbox" checked={setting.enabled} disabled={saving || !setting.allowed && !setting.enabled}
    onChange={event => void choose(event.target.checked)}/>{t("copilot.work.prepareMeetings")}</label>
    {setting.enabled && <label className="ag-check"><input type="checkbox" checked={setting.lightweight} disabled={saving || !setting.allowed}
      onChange={event => void choose(event.target.checked, true)}/>{t("copilot.work.lightPreparation")}</label>}
    {!setting.allowed && <p className="ag-detail">{t("copilot.work.preparationDisabled")}</p>}
    {problem && <p className="cp-error" role="alert">{problem}</p>}</div>;
}

export default function AgentPage(props: AppPageProps) {
  return props.route.split("?")[0] === "/chat/agent" ? <PrivateConversation/> : <WorkPage {...props}/>;
}

function WorkPage({ app, files }: AppPageProps) {
  const t = useT();
  const work = useWorkStatus();
  return <div className="cp-page ag-page">
    <ProductBar app={app}/>
    <main className="ag-main" aria-label={t("copilot.work.title")}>
      <TaskOverview work={work} files={files} includeSchedule/>
    </main>
  </div>;
}

export function TaskOverview({ work, files, includeSchedule }: { work: ReturnType<typeof useWorkStatus>; files: AppPageProps["files"]; includeSchedule?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const modelsConfigured = useModelsConfigured();
  const { agent } = useAgent();
  const { status, error, load } = work;
  const { asked, load: loadAsked } = useAsked(status ? status.agent.id : undefined);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const act = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key); setProblem("");
    try { await work(); } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
    setBusy("");
    await Promise.all([load(), loadAsked()]);
  };
  const time = (at: number) => displayDateTime(at);
  const waiting = (asked ?? []).filter((request) => request.state === "waiting" && request.mayDecide);
  const listedRequests = waiting.map(request => request.id);
  const changes = usePendingChanges(listedRequests);
  const decide = (id: string, decision: "approve" | "decline") => act(id, async () => {
    // Deciding through the linked change records the decision and answers the request in one operation.
    const change = changes.items.find(item => item.requestId === id && !item.worktreeId
      && (item.status === "pending" || item.status === "changes_requested"));
    if (!change) return callCapability(requestOperations.decide.id, { id, decision });
    if (decision === "decline") return callCapability(pendingChangeCapabilities.discard, { id: change.id });
    return callCapability(pendingChangeCapabilities.confirm, { id: change.id, fromCard: true });
  });
  const compact = !includeSchedule;
  const heldByMonthlyBudget = status?.state === "idle" && status.failures.some(failure => failure.budgetPeriod === "month");

  return <>
      {status === undefined && <LoadingBar label={t("copilot.loading")}/>}
      {status === null && <>
        <p className={modelsConfigured ? "cp-error" : "ag-empty"} role={modelsConfigured ? "alert" : "status"}>{error || t("copilot.work.noAgent")}</p>
        <PendingChangesPanel changes={changes}/>
      </>}
      {status && <>
        <header className="ag-head">
          {agent && <AgentFaceView face={agent.face} seed={agent.id} size={56} state={faceOf[status.state] ?? "idle"} label={agent.label} still={status.state === "stopped" || status.state === "suspended"}/>}
          <div className="ag-who">
            <h1 className="ag-name">{compact ? status.agent.name : status.agent.label}</h1>
            <p className="ag-state" data-state={status.state}>
              <span className="ag-chip">{t(`copilot.work.state.${status.state}`)}</span>
              <span className="ag-reason">{t(heldByMonthlyBudget ? "copilot.work.reason.monthlyBudget" : `copilot.work.reason.${status.state}`, { name: status.agent.name })}</span>
            </p>
            {status.nextWake !== undefined && <p className="ag-next-check">{t("copilot.work.nextCheck", { time: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: status.hours.timeZone }).format(status.nextWake), zone: status.hours.timeZone })}</p>}
          </div>
          <div className="ag-actions">
            {status.state === "stopped"
              ? <Button variant="outlined" icon={Play} disabled={busy !== ""} onClick={() => act("resume", () => callCapability("copilot.agent.resume"))}>{t("copilot.work.resume")}</Button>
              : <>
                <Button variant="outlined" disabled={busy !== "" || !status.proactive.on || status.state === "notConfigured"} onClick={() => act("wake", () => callCapability("copilot.agent.wake"))}>{t("copilot.work.checkNow")}</Button>
                <Button variant="outlined" icon={StopCircle} disabled={busy !== ""} onClick={() => act("stop", () => callCapability("copilot.agent.stop"))}>{t("copilot.work.stop")}</Button>
              </>}
            {!compact && <IconButton icon={Settings} href="#/copilot/agent" label={t("copilot.work.settings")}/>}
          </div>
        </header>
        {problem && <p className="cp-error" role="alert">{problem}</p>}

        {(!compact || waiting.length > 0) && <section className="ag-section" aria-labelledby="ag-proposals">
          <h2 id="ag-proposals">{t("copilot.work.proposals")}{waiting.length > 0 && <span className="ag-count">{waiting.length}</span>}</h2>
          {waiting.length
            ? <ul className="ag-list">{waiting.map((request) => <Proposal key={request.id} request={request} busy={busy !== "" || changes.loaded === undefined}
                onAccept={() => decide(request.id, "approve")}
                onDecline={() => decide(request.id, "decline")}/>)}</ul>
            : <p className="ag-empty">{t("copilot.work.noProposals")}</p>}
        </section>}

        <PendingChangesPanel changes={changes} listedRequests={listedRequests} compact={compact}
          showClear={Boolean(asked && !waiting.length && !status.waiting && !status.current.length && !status.failures.length)}/>

        {status.failures.length > 0 && <section className="ag-section" aria-labelledby="ag-failures">
          <h2 id="ag-failures">{t("copilot.work.failures")}<span className="ag-count">{status.failures.length}</span></h2>
          <ul className="ag-list">{status.failures.map((failure) => <Failure key={failure.id} failure={failure} name={status.agent.name}/>)}</ul>
        </section>}

        {(!compact || status.current.length > 0) && <section className="ag-section" aria-labelledby="ag-now">
          <h2 id="ag-now">{t("copilot.work.now")}{status.current.length > 0 && <span className="ag-count">{status.current.length}</span>}</h2>
          {status.current.length
            ? <ul className="ag-list">{status.current.map((work) => <li key={work.run} className="ag-row"><ProgressActivity size={18} className="cp-spin"/><span className="ag-text"><UserText>{work.prompt}</UserText></span><span className="ag-time">{time(work.startedAt)}</span></li>)}</ul>
            : <p className="ag-empty">{t("copilot.work.nothingNow")}</p>}
        </section>}

        {(!compact || status.outputs.length > 0) && <section className="ag-section" aria-labelledby="ag-outputs">
          <h2 id="ag-outputs">{t("copilot.work.outputs")}{status.outputs.length > 0 && <span className="ag-count">{status.outputs.length}</span>}</h2>
          {status.outputs.length
            ? <ul className="ag-list">{status.outputs.map((entry) => {
              const file = entry.resource?.type === FILE_RESOURCE ? files.find(item => item.id === entry.resource?.id) : undefined;
              const action = capabilityLabel(t, entry.capability, { description: entry.title, input: file });
              const href = hrefOf(entry.resource);
              return <li key={entry.id} className="ag-row">
                <span className="ag-text">
                  <UserText>{file ? file.name : action}</UserText>
                  <span className="ag-detail">{file && action} {time(entry.at)}</span>
                </span>
                {href && <a className="ag-link" href={href}><ExternalLink size={16}/>{t("copilot.work.open")}</a>}
              </li>;
            })}</ul>
            : <p className="ag-empty">{t("copilot.work.noOutputs")}</p>}
        </section>}

        <section className="ag-section" aria-labelledby="ag-activity">
          <h2 id="ag-activity">{t("copilot.work.activity")}</h2>
          <p className="ag-empty">{t("copilot.work.activityLead", { agent: status.agent.name })}</p>
          <a className="ag-link" href={`#/agents/activity/${encodeURIComponent(status.agent.id)}`}><ExternalLink size={16}/>{t("copilot.work.activityOpen")}</a>
        </section>

        {includeSchedule && <ScheduledActions/>}

        <details className="ag-preferences" open={includeSchedule}>
          <summary>{t("copilot.work.preferences")}</summary>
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
            {status.wakeSchedule && <p className="ag-text">{t("copilot.work.checkInterval", { interval: repeatIntervalLabel(status.wakeSchedule, locale) })}</p>}
            <PersonalWakeCadence onSaved={() => { void load(); }}/>
            <MeetingPreparation/>
            <DailyReport/>
            <ApprovalRule/>
            <a className="ag-link" href="#/copilot/agent">{t("copilot.work.settings")}</a>
          </section>
        </details>
      </>}
  </>;
}

// Show the target beside the translated action. A proposal's description can also be generic API prose.
function proposalSubject(request: WorkspaceRequest) {
  if (request.kind === "plan") return;
  const { capability, description, input } = request;
  if (capability === "drive.file.update" && input?.starred === true && description !== capability) return description;
  if (capability === "automation.flow.create" && description !== capability) return description;
  const subject = request.shown?.calendar?.title ?? input?.title ?? input?.name;
  return typeof subject === "string" ? subject : undefined;
}

/**
 * A request the person's agent asked of them (AP3): what it would do, to whom, why, and the request's own page, where
 * the same decision is made with everything it binds shown. Approving here is the same decision as there.
 */
function Proposal({ request, busy, onAccept, onDecline }: { request: WorkspaceRequest; busy: boolean; onAccept: () => void; onDecline: () => void }) {
  const t = useT();
  const to = request.shown?.recipients ?? request.shown?.guests ?? [];
  const description = request.description?.split(/(?<=[.!?])\s/)[0];
  const action = request.capability && capabilityLabel(t, request.capability, { input: request.input, description });
  const subject = proposalSubject(request);
  let title = action || description || t("copilot.work.openRequest");
  if (request.kind === "plan") {
    title = request.plan?.title ?? request.description ?? t("workspace.capability.ask_for_plan");
  } else if (request.capability === "automation.flow.run" && request.description?.startsWith("Run ")) {
    // Stored agent proposals carry the flow name in their title. The input only has the flow id.
    title = t("copilot.work.runFlow", { name: request.description.slice(4) });
  }
  const savesFlow = request.capability === "automation.flow.create";
  return <li className="ag-row ag-proposal" data-capability={request.capability ?? request.kind}>
    <div className="ag-text">
      {savesFlow && <span className="ag-flow-label"><Workflow size={18}/>{t("copilot.work.flowSuggestion")}</span>}
      <strong><UserText>{savesFlow && subject ? subject : title}</UserText></strong>
      {!savesFlow && subject && subject !== title && <span className="ag-detail"><UserText>{subject}</UserText></span>}
      {to.length > 0 && <span className="ag-detail">{t("copilot.work.to", { to: to.join(", ") })}</span>}
      {request.kind === "plan" && <span className="ag-detail">{t("copilot.work.planActs", { count: request.plan?.acts.length ?? 0 })}</span>}
      {request.message && <details className="ag-detail">
        <summary>{t("copilot.work.requestNote")}</summary>
        <UserText>{request.message}</UserText>
      </details>}
      {savesFlow && <FlowReview input={request.input}/>}
      {savesFlow && <span className="ag-draft-note"><CirclePause size={16}/>{t("copilot.work.approveDraft")}</span>}
      {!savesFlow && <a className="ag-link" href={requestPage(request.id)}><ExternalLink size={16}/>{t("copilot.work.openRequest")}</a>}
    </div>
    <div className="ag-buttons">
      {savesFlow && <a className="ag-link" href={requestPage(request.id)}><ExternalLink size={16}/>{t("copilot.work.openRequest")}</a>}
      <Button variant="filled" icon={Check} disabled={busy} onClick={onAccept}>{t(savesFlow ? "copilot.work.saveDraft" : "copilot.work.accept")}</Button>
      <Button variant="outlined" icon={X} disabled={busy} onClick={onDecline}>{t("copilot.work.decline")}</Button>
    </div>
  </li>;
}

function Failure({ failure, name }: { failure: FailureView; name: string }) {
  const t = useT();
  const access = failure.action?.kind === "requestAccess" ? hrefOf(failure.action.resource) : undefined;
  return <li className="ag-row ag-failure">
    <CircleAlert size={18}/>
    <div className="ag-text">
      <strong>{t(`copilot.work.failure.${failure.budgetPeriod === "month" ? "monthlyBudget" : failure.kind}`, { name, subject: failure.subject ?? "" })}</strong>
      <span className="ag-detail">{t("copilot.work.failureCount", { count: failure.count })}{failure.paused ? ` · ${t("copilot.work.paused")}` : ""}</span>
    </div>
    {access && <Button variant="filled" href={access}>{t("copilot.work.askAccess")}</Button>}
    {failure.action?.kind === "tellAdministrator" && <span className="ag-detail">{t("copilot.work.tellAdministrator")}</span>}
  </li>;
}
