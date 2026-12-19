import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { apps, type AppPageProps, type RequestIdentityProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { UserText } from "@open-workspace/client-core/text";
import { requestEvents, requestOperations as ops, type RequestDecider, type WorkspaceRequest } from "@open-workspace/core/request";
import { SERVICE_ACCOUNT_RESOURCE } from "@open-workspace/core/service-account";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleCheck, Clock3, Layers, MessageSquareText, ShieldCheck, X } from "@open-workspace/client-core/ui/icons";
import { meetingHighlightsPreview, personalReplyPreview } from "./RequestReply.tsx";
import { calendarAction, FactList, RequestPreview } from "./RequestPreview";
import "./requests.css";

/*
 * The page a request is decided on (AP3; AGP-030, AGP-033). One place to read the proposed action and decide, whether a person, an app or an
 * agent asked. Whoever asked sees where it stands and may take it back. Everything shown comes from the request as the
 * server answers it to this person: a request that is not theirs to see is not there.
 */

type Translate = ReturnType<typeof useT>;

/** The access a request for access asks for, by the action the resource's rules name. */
const accessOf = (action: string | undefined) => action === "edit" || action === "create_child" ? "edit" : action === "comment" ? "comment" : "view";
function deciderText(decider: RequestDecider, t: Translate) {
  if (decider.kind === "administrators") return t("identity.request.decider.administrators");
  if (decider.kind === "person") return t("identity.request.decider.person");
  if (decider.type === "drive.drive") return t("identity.request.decider.driveManagers");
  if (decider.type === SERVICE_ACCOUNT_RESOURCE) return t("identity.request.decider.serviceAccount");
  if (decider.type === "automation.taskowner") return t("identity.request.decider.taskOwner");
  return t("identity.request.decider.managers");
}

function titleOf(request: WorkspaceRequest, t: Translate) {
  const who = request.app?.name ?? request.asker.name;
  const action = calendarAction(request);
  if (action) return t("identity.request.calendar.title", { who, action });
  if (request.kind === "confirmation" && request.capability === "mail.message.send") return t("identity.request.mail.title", { who });
  if (request.kind === "access") return t("identity.request.title.access", { who: request.asker.name, access: accessOf(request.action), named: request.resource?.name ? "yes" : "no", name: request.resource?.name ?? "" });
  return t(`identity.request.title.${request.kind}`, { who });
}

/** What the approving button does, in its own text (AGP-030): the access given and to whom, or the one act allowed. */
function approveText(request: WorkspaceRequest, t: Translate) {
  if (request.kind === "access") return t("identity.request.approve.access", { who: request.asker.name, access: accessOf(request.action) });
  if (request.kind === "plan") return t("identity.request.approve.plan", { count: request.plan?.acts.length ?? 0 });
  const action = calendarAction(request);
  if (action) return t("identity.request.calendar.approve", { action });
  const recipients = request.shown?.recipients ?? request.shown?.guests ?? [];
  if (request.capability === "mail.message.send" && recipients.length) return t("identity.request.approve.mail", { count: recipients.length, recipient: recipients[0] });
  return recipients.length ? t("identity.request.approve.once.to", { recipients: recipients.join(", "), count: recipients.length }) : t("identity.request.approve.once");
}

function RequestDetails({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  const locale = useLocale();
  const rows: [string, ReactNode][] = [];
  if (request.app) {
    rows.push([
      t("identity.request.fact.for"),
      request.asker.kind === "person" ? <PersonChip id={request.asker.id} name={request.asker.name}/> : <UserText>{request.asker.name}</UserText>,
    ]);
  }
  if (request.kind === "access" && request.resource && !request.resource.name) rows.push([t("identity.request.fact.resource"), <UserText>{request.resource.id}</UserText>]);
  if (request.state === "waiting") {
    rows.push([t("identity.request.fact.deciders"), request.deciders.map(decider => deciderText(decider, t)).join(", ")]);
    rows.push([t("identity.request.fact.until"), <time dateTime={new Date(request.expiresAt).toISOString()}>{displayDate(request.expiresAt, locale, { dateStyle: "medium", timeStyle: "short" })}</time>]);
  }
  if (request.decidedBy) rows.push([t("identity.request.fact.decidedBy"), <PersonChip id={request.decidedBy.id} name={request.decidedBy.name}/>]);
  if (request.systemMessage === "organizationReview") rows.push([t("identity.request.fact.review"), t("identity.request.organizationReview")]);
  if (request.rule) rows.push([t("identity.request.fact.rule"), <UserText>{t("identity.request.fact.ruleLevel", { rule: request.rule.key, level: request.rule.level })}</UserText>]);
  return rows.length > 0 && <details className="rq-details"><summary><ShieldCheck size={18}/>{t("identity.request.details")}<ChevronDown size={18}/></summary><FactList rows={rows}/></details>;
}

function WithRequestIdentity({ request, children }: RequestIdentityProps) {
  const Identity = apps().map(app => app.requestIdentity?.(request)).find(Boolean);
  return Identity ? <Identity request={request}>{children}</Identity> : children(request);
}

function RequestActor({ request, identity }: { request: WorkspaceRequest; identity?: ReactNode }) {
  if (identity) return <>{identity}</>;
  if (!request.app && request.asker.kind === "person") {
    return <PersonChip id={request.asker.id} name={request.asker.name}/>;
  }
  const name = request.app?.name ?? request.asker.name;
  return <><span className="rq-app-mark"><Layers size={18}/></span><UserText>{name}</UserText></>;
}

function RequestApproverVotes({ request }: { request: WorkspaceRequest }) {
  const approvals = request.approvals ?? [];
  if ((request.requiredApprovals ?? 1) <= 1 || approvals.length === 0) return null;
  return <div className="rq-approvers">
    {approvals.map((vote) => (
      <span key={vote.id} className="rq-approver-vote">
        <Check size={14} className="rq-approver-check" aria-hidden="true"/>
        <PersonChip id={vote.id} name={vote.name} size={20}/>
      </span>
    ))}
  </div>;
}

function RequestQuorum({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  const required = request.requiredApprovals ?? 1;
  if (required <= 1) return null;
  const approvals = request.approvals ?? [];
  return <section className="rq-quorum" aria-label={t("identity.request.quorumApprovedBy")}>
    <div className="rq-quorum-head">
      <span className="rq-caption">{t("identity.request.quorumApprovedBy")}</span>
      <span className="rq-badge rq-quorum-badge">{t("identity.request.quorumProgress", { approved: approvals.length, required })}</span>
    </div>
    {approvals.length > 0 ? <RequestApproverVotes request={request}/> : <p className="rq-caption">{t("identity.request.quorumNone")}</p>}
  </section>;
}

function RequestState({ request, live }: { request: WorkspaceRequest; live?: boolean }) {
  const t = useT();
  const Icon = request.state === "approved" ? CircleCheck : request.state === "waiting" || request.state === "lapsed" ? Clock3 : X;
  const required = request.requiredApprovals ?? 1;
  return <div className="rq-state" role={live ? "status" : undefined}><span className="rq-badge" data-state={request.state}>
    <Icon size={16}/>{t(`identity.request.state.${request.state}`)}</span>
    {required > 1 && <span className="rq-badge rq-quorum-badge">{t("identity.request.quorumProgress", { approved: request.approvals?.length ?? 0, required })}</span>}
    {live && request.state === "declined" && request.reason && <span className="rq-decline-note"> <UserText>{request.reason}</UserText></span>}</div>;
}

function One({ id }: { id: string }) {
  const [found, setRequest] = useState<WorkspaceRequest>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useLiveEvents([...requestEvents.map(event => event.type), "automation.flow.taskownerchanged"], event => {
    if (event.subject === id || event.type === "automation.flow.taskownerchanged") refresh();
  }, refresh);
  const waitingForOwner = found?.mayDecide && found.state === "waiting" && found.deciders.some(decider => decider.kind === "managers" && decider.type === "automation.taskowner");
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    // Reassignment may also revoke access to the event that announces the change.
    const timer = waitingForOwner ? window.setInterval(visible, 4000) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
      window.clearInterval(timer);
    };
  }, [refresh, waitingForOwner]);

  useEffect(() => {
    let live = true;
    callCapability<WorkspaceRequest>(ops.get.id, { id }).then((found) => {
      if (live) { setRequest(found); setError(previous => previous === "loadFailed" || previous === "missing" ? undefined : previous); }
    }, (cause: unknown) => {
      if (!live) return;
      setRequest(undefined);
      setError(cause instanceof CapabilityRefusal && cause.code === "not_found" ? "missing" : "loadFailed");
    });
    return () => { live = false; };
  }, [id, revision]);

  const show = (request?: WorkspaceRequest, identity?: ReactNode) =>
    <Decision id={id} request={request} identity={identity} error={error} setRequest={setRequest} setError={setError}/>;
  return found ? <WithRequestIdentity request={found}>{show}</WithRequestIdentity> : show();
}

function Decision({ id, request, identity, error, setRequest, setError }: {
  id: string; request?: WorkspaceRequest; identity?: ReactNode; error?: string;
  setRequest(request?: WorkspaceRequest): void; setError(error?: string): void;
}) {
  const t = useT();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function act(action: "approve" | "decline" | "cancel") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setRequest(action === "cancel" ? await callCapability<WorkspaceRequest>(ops.cancel.id, { id })
        : await callCapability<WorkspaceRequest>(ops.decide.id, { id, decision: action, ...(action === "decline" && reason.trim() ? { reason: reason.trim() } : {}) }));
    } catch (cause) {
      // A refusal says why in words a person can act on: a shared drive that takes nobody from outside it, say.
      if (cause instanceof CapabilityRefusal && cause.code === "not_found") {
        setRequest(undefined);
        setError("missing");
      } else setError(cause instanceof CapabilityRefusal ? `:${cause.message}` : "actionFailed");
    } finally { setBusy(false); }
  }

  const reviewingMail = request?.mayDecide && request.kind === "confirmation" && request.capability === "mail.message.send";
  const mail = reviewingMail ? request.input : undefined;
  const calendar = request && calendarAction(request);
  const missingReply = !!request && (personalReplyPreview(request) === null || meetingHighlightsPreview(request) === null);
  return <main className="rq-page"><div className="rq-column">
    <a className="rq-back" href="#/requests"><ArrowLeft size={18}/>{t("identity.request.all")}</a>
    <h1>{request ? <UserText>{titleOf(request, t)}</UserText> : t("identity.request.heading")}</h1>
    {request && <>
      <div className="rq-byline"><div className="rq-source"><span className="rq-caption">{t("identity.request.from")}</span>
        <header className="rq-actor"><RequestActor request={request} identity={identity}/></header></div><RequestState request={request} live/></div>
      <div className="rq-paper">
        <RequestPreview request={request} mail={mail} reviewingMail={!!reviewingMail}/>
        <RequestQuorum request={request}/>
        <RequestDetails request={request}/>
      </div>
      {request.mayDecide && <section className="rq-decision" aria-label={t("identity.request.decision")}>
        <h2>{t("identity.request.decision")}</h2>
        <p>{calendar ? t("identity.request.calendar.effect", { action: calendar }) : t(mail ? "identity.request.effect.mail" : `identity.request.effect.${request.kind}`)}</p>
        <div className="rq-controls">{!missingReply && <details className="rq-reason">
          <summary><MessageSquareText size={18}/>{t("identity.request.addReason")}</summary>
          <input aria-label={t("identity.request.reason")} value={reason} disabled={busy} maxLength={1000} autoComplete="off" onChange={event => setReason(event.target.value)}/>
        </details>}
          <div className="rq-actions">
            <button type="button" className="rq-secondary" disabled={busy} onClick={() => void act("decline")}>{t("identity.request.decline")}</button>
            <button type="button" className="rq-primary" disabled={busy || missingReply || !!reviewingMail && !mail} onClick={() => void act("approve")}><Check size={18}/><UserText>{approveText(request, t)}</UserText></button>
          </div>
        </div>
      </section>}
      {!request.mayDecide && request.state === "waiting" && <div className="rq-actions"><button type="button" className="rq-secondary" disabled={busy} onClick={() => void act("cancel")}>{t("identity.request.cancel")}</button></div>}
    </>}
    {!request && !error && <LoadingBar label={t("identity.request.loading")}/>}
    {error && <p className="rq-alert" role="alert">{error.startsWith(":") ? <UserText>{error.slice(1)}</UserText> : t(`identity.request.${error}`)}</p>}
  </div></main>;
}

function All() {
  const t = useT();
  const [lists, setLists] = useState<{ decide: WorkspaceRequest[]; asked: WorkspaceRequest[]; decided: WorkspaceRequest[] }>();
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    Promise.all((["decider", "asker", "decided"] as const).map(role => callCapability<WorkspaceRequest[]>(ops.list.id, { role, limit: 50 })))
      .then(([decide, asked, decided]) => { setFailed(false); setLists({ decide, asked, decided }); }, () => setFailed(true));
  }, []);
  useEffect(load, [load]);
  useLiveEvents([...requestEvents.map(event => event.type), "automation.flow.taskownerchanged"], load, load);
  const group = (requests: WorkspaceRequest[], heading: string, empty: string) => <section className="rq-group rq-paper">
    <h2>{heading}</h2>
    {requests.length ? <ul aria-label={heading}>{requests.map(item => <li key={item.id}>
      <WithRequestIdentity request={item}>{(request, identity) => <>
        <div className="rq-row-main"><a href={`#/requests/${encodeURIComponent(request.id)}`}><UserText>{titleOf(request, t)}</UserText></a>
          <div className="rq-actor"><RequestActor request={request} identity={identity}/></div>
          <RequestApproverVotes request={request}/></div>
        <RequestState request={request}/><ChevronRight className="rq-forward" size={18}/>
      </>}</WithRequestIdentity>
    </li>)}</ul> : <p>{empty}</p>}
  </section>;
  return <main className="rq-page"><div className="rq-column rq-inbox">
    <a className="rq-back" href="#/"><ArrowLeft size={18}/>{t("identity.request.workspaceHome")}</a>
    <h1>{t("identity.request.heading")}</h1>
    {failed ? <p className="rq-alert" role="alert">{t("identity.request.loadFailed")}</p> : !lists ? <LoadingBar label={t("identity.request.loading")}/> : <>
      {group(lists.decide, t("identity.request.toDecide"), t("identity.request.noneToDecide"))}
      {group(lists.asked, t("identity.request.asked"), t("identity.request.noneAsked"))}
      {group(lists.decided, t("identity.request.decided"), t("identity.request.noneDecided"))}
    </>}
  </div></main>;
}

export default function RequestsPage({ app, route }: AppPageProps) {
  const segment = /^\/requests\/([^/?]+)/.exec(route)?.[1];
  let id: string | undefined;
  try { id = segment ? decodeURIComponent(segment) : undefined; } catch { id = undefined; }
  return <PageSurface mode="workspace" app={app} chrome={{ bar: false }}>{id ? <One key={id} id={id}/> : <All/>}</PageSurface>;
}
