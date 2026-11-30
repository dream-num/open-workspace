import { useCallback, useEffect, useState, type ReactNode } from "react";
import { apps, homeApp, type AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { requestEvents, requestOperations as ops, type RequestDecider, type WorkspaceRequest } from "@open-workspace/core/request";
import { SERVICE_ACCOUNT_RESOURCE } from "@open-workspace/core/service-account";

/*
 * The page a request is decided on (AP3; AGP-030, AGP-033). It is the sign-in card, which is one column at a phone's
 * width: what is asked, by whom and through which app, what approving does, and two buttons whose text says what
 * each does. Whoever asked sees where it stands and may take it back. Everything shown comes from the request as the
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
  if (request.kind === "confirmation" && request.capability === "mail.message.send") return t("identity.request.mail.title", { who });
  if (request.kind === "access") return t("identity.request.title.access", { who: request.asker.name, access: accessOf(request.action), named: request.resource?.name ? "yes" : "no", name: request.resource?.name ?? "" });
  return t(`identity.request.title.${request.kind}`, { who });
}

/** What the approving button does, in its own text (AGP-030): the access given and to whom, or the one act allowed. */
function approveText(request: WorkspaceRequest, t: Translate) {
  if (request.kind === "access") return t("identity.request.approve.access", { who: request.asker.name, access: accessOf(request.action) });
  if (request.kind === "plan") return t("identity.request.approve.plan", { count: request.plan?.acts.length ?? 0 });
  const recipients = request.shown?.recipients ?? request.shown?.guests ?? [];
  return recipients.length ? t("identity.request.approve.once.to", { recipients: recipients.join(", "), count: recipients.length }) : t("identity.request.approve.once");
}

function Facts({ request, mail }: { request: WorkspaceRequest; mail?: WorkspaceRequest["input"] }) {
  const t = useT();
  const locale = useLocale();
  const when = (value: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(value);
  const { shown, resource } = request;
  const rows: [string, string][] = [];
  if (request.app) rows.push([t("identity.request.fact.app"), request.app.name]);
  rows.push([t("identity.request.fact.for"), request.asker.name]);
  if (mail) {
    rows.push([t("identity.request.mail.from"), resource?.id ?? String(mail.mailbox)]);
    for (const header of ["to", "cc", "bcc"] as const) {
      const listed = mail[header];
      if (!Array.isArray(listed)) continue;
      const addresses = new Set(listed.filter((entry): entry is string => typeof entry === "string").map(entry => entry.trim().toLowerCase()));
      const confirmed = shown?.recipients?.filter(entry => addresses.has(entry));
      if (confirmed?.length) rows.push([t(`identity.request.mail.${header}`), confirmed.join(", ")]);
    }
    rows.push([t("identity.request.mail.subject"), typeof mail.subject === "string" && mail.subject.trim() || t("identity.request.mail.noSubject")]);
  } else {
    if (resource) rows.push([t("identity.request.fact.resource"), resource.name ?? resource.id]);
    if (shown?.recipients?.length) rows.push([t("identity.request.fact.recipients"), shown.recipients.join(", ")]);
  }
  if (shown?.guests?.length) rows.push([t("identity.request.fact.guests"), shown.guests.join(", ")]);
  if (shown?.attachments?.length) {
    rows.push([t("identity.request.fact.attachments"), shown.attachments.map((file) => file.version
      ? t("identity.request.fact.attachmentVersion", { name: file.name ?? file.id, version: file.version }) : file.name ?? file.id).join(", ")]);
  }
  if (shown?.audience) rows.push([t("identity.request.fact.audience"), shown.audience]);
  if (shown?.targetVersion) rows.push([t("identity.request.fact.targetVersion"), shown.targetVersion]);
  if (request.rule) rows.push([t("identity.request.fact.rule"), t("identity.request.fact.ruleLevel", { rule: request.rule.key, level: request.rule.level })]);
  if (request.state === "waiting") {
    rows.push([t("identity.request.fact.deciders"), request.deciders.map((decider) => deciderText(decider, t)).join(", ")]);
    rows.push([t("identity.request.fact.until"), when(request.expiresAt)]);
  }
  if (request.decidedBy) rows.push([t("identity.request.fact.decidedBy"), request.decidedBy.name]);
  return <dl className="consent-organization">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd><UserText>{value}</UserText></dd></div>)}</dl>;
}

/**
 * The acts of a plan an administrator's own agent asks for (section 13.1 of the agent permissions), in the order they
 * run: each as its capability says it, with what it acts on, its input and the agent's reason, which is data.
 */
function PlanActs({ request }: { request: WorkspaceRequest }) {
  const t = useT();
  if (!request.plan) return null;
  return <><h2>{t("identity.request.plan.acts")}</h2>
    <ol className="consent-plan">{request.plan.acts.map((act, index) => <li key={index} data-capability={act.capability}>
      <strong><UserText>{act.description}</UserText></strong> <code>{act.capability}</code>
      {act.target && <div><UserText>{t("identity.request.plan.on", { type: act.target.type, id: act.target.id })}</UserText></div>}
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><UserText>{JSON.stringify(act.input, null, 2)}</UserText></pre>
      {act.why && <div><UserText>{t("identity.request.plan.why", { why: act.why })}</UserText></div>}
    </li>)}</ol></>;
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
  const Identity = found && apps().map(app => app.requestIdentity?.(found)).find(Boolean);
  return found && Identity ? <Identity request={found}>{show}</Identity> : show(found);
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
  const governedMail = reviewingMail && request.deciders.some(decider => decider.kind === "managers" && decider.type === "automation.taskowner");
  return <main className="sign-in"><div className="sign-in-card consent consent-grants">
    <header>{identity ?? <><ProductIcon kind={homeApp().id} size={20}/>{t("workspace.signIn")}</>}</header>
    <div>
      <h1>{request ? <UserText>{titleOf(request, t)}</UserText> : t("identity.request.heading")}</h1>
      {request?.description && request.kind !== "access" && !mail && <p><UserText>{request.description}</UserText></p>}
      {request?.message && !governedMail && <><h2>{t("identity.request.message")}</h2><p><UserText>{request.message}</UserText></p></>}
      {request && <Facts request={request} mail={mail}/>}
      {mail && <><h2>{t("identity.request.mail.body")}</h2>
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><UserText>{typeof mail.text === "string" && mail.text || t("identity.request.mail.empty")}</UserText></p></>}
      {governedMail && !mail && <p role="alert">{t("identity.request.mail.unavailable")}</p>}
      {request?.kind === "plan" && <PlanActs request={request}/>}
      {request?.kind === "access" && request.resource && request.mayDecide && <p><a href={`/d/${encodeURIComponent(request.resource.id)}`}>{t("identity.request.openFile")}</a></p>}
      {isPersonalReply(request) && <>
        <h2>{t("identity.request.reply.body")}</h2>
        {typeof request.input?.text === "string"
          ? <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><UserText>{request.input.text}</UserText></p>
          : <p role="alert"><a href="#/chat/agent">{t("identity.request.reply.revise")}</a></p>}
      </>}
    </div>
    <div className="sign-in-ways">
      {request ? <>
        <p role="status">{t(`identity.request.state.${request.state}`)}{request.state === "declined" && request.reason ? <> <UserText>{request.reason}</UserText></> : null}</p>
        {isPersonalReply(request) && typeof request.input?.text !== "string" ? <div className="consent-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => void act("decline")}>{t("identity.request.decline")}</button>
          <button type="button" className="primary" disabled><UserText>{approveText(request, t)}</UserText></button>
        </div> : request.mayDecide && <>
          <p>{t(`identity.request.effect.${request.kind}`)}</p>
          <label className="sign-in-field"><span>{t("identity.request.reason")}</span>
            <input value={reason} disabled={busy} maxLength={1000} autoComplete="off" onChange={(event) => setReason(event.target.value)}/></label>
          <div className="consent-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void act("decline")}>{t("identity.request.decline")}</button>
            <button type="button" className="primary" disabled={busy || !!governedMail && !mail} onClick={() => void act("approve")}><UserText>{approveText(request, t)}</UserText></button>
          </div>
        </>}
        {!request.mayDecide && request.state === "waiting" && <div className="consent-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => void act("cancel")}>{t("identity.request.cancel")}</button>
        </div>}
      </> : !error && <p role="status">{t("identity.request.loading")}</p>}
      {error && <p role="alert">{error.startsWith(":") ? <UserText>{error.slice(1)}</UserText> : t(`identity.request.${error}`)}</p>}
      <p><a href="#/requests">{t("identity.request.all")}</a></p>
    </div>
  </div></main>;
}

function isPersonalReply(request?: WorkspaceRequest): request is WorkspaceRequest {
  return !!request?.mayDecide && request.kind === "confirmation" && request.capability === "mail.message.reply"
    && request.app?.client.startsWith("agent:") === true;
}

function All() {
  const t = useT();
  const [lists, setLists] = useState<{ decide: WorkspaceRequest[]; asked: WorkspaceRequest[] }>();
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    Promise.all([callCapability<WorkspaceRequest[]>(ops.list.id, { role: "decider" }), callCapability<WorkspaceRequest[]>(ops.list.id, { role: "asker", limit: 50 })])
      .then(([decide, asked]) => setLists({ decide, asked }), () => setFailed(true));
  }, []);
  useEffect(load, [load]);
  const row = (request: WorkspaceRequest) => <li key={request.id}>
    <a href={`#/requests/${encodeURIComponent(request.id)}`}><UserText>{titleOf(request, t)}</UserText></a> <span>{t(`identity.request.state.${request.state}`)}</span>
  </li>;
  return <main className="sign-in"><div className="sign-in-card consent consent-grants">
    <header><ProductIcon kind={homeApp().id} size={20}/>{t("workspace.signIn")}</header>
    <div><h1>{t("identity.request.heading")}</h1></div>
    <div className="sign-in-ways">
      {failed ? <p role="alert">{t("identity.request.loadFailed")}</p> : !lists ? <p role="status">{t("identity.request.loading")}</p> : <>
        <h2>{t("identity.request.toDecide")}</h2>
        {lists.decide.length ? <ul aria-label={t("identity.request.toDecide")}>{lists.decide.map(row)}</ul> : <p>{t("identity.request.noneToDecide")}</p>}
        <h2>{t("identity.request.asked")}</h2>
        {lists.asked.length ? <ul aria-label={t("identity.request.asked")}>{lists.asked.map(row)}</ul> : <p>{t("identity.request.noneAsked")}</p>}
      </>}
    </div>
  </div></main>;
}

export default function RequestsPage({ route }: AppPageProps) {
  const segment = /^\/requests\/([^/?]+)/.exec(route)?.[1];
  let id: string | undefined;
  try { id = segment ? decodeURIComponent(segment) : undefined; } catch { id = undefined; }
  return id ? <One key={id} id={id}/> : <All/>;
}
