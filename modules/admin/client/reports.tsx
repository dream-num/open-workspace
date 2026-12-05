import { useCallback, useEffect, useMemo, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { finished, type TaskView } from "@open-workspace/core/task";

/*
 * Reporting (W7, W14): the organization's audit log, and its tasks with the deployment's queues. They take the
 * places the console kept for them (console.tsx) and call Admin's capabilities (modules/admin/server/work.ts).
 */

interface AuditRecord {
  id: string; at: number; actor: { id: string; name: string; kind: string; agent?: { id: string; name: string } }; channel: string; capability: string; outcome: string; requestId: string; correlationId?: string; taskId?: string;
  /** The task and the operation the record belongs to: the ids the person's own activity shows (AGP-044). */
  task?: string; operationId?: string;
  /** The app the person acted through, with the grant it acted under. */
  delegation?: { client: string; name: string; grant?: string };
  /** The file or other resource the record is about, and appointment attribution when delegated. */
  operation?: { resource?: { type: string; id: string }; appointment?: string; undoes?: string };
}
interface QueueStats { queue: { name: string; concurrency: number; maxWaiting: number; organizationShare: number }; counts: Record<string, number>; runningHere: number; restingUntil?: number }

function useWhen() {
  const locale = useLocale();
  return (time: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(time);
}

/**
 * The kinds of action the audit is filtered by: the start of the capabilities' ids each covers (ENT-015). They are
 * written from the module's name because they are capability ids, which the page's check of messages would otherwise
 * take for message ids, as it does not for a capability named to `capability(...)`.
 */
const cap = (module: string, rest = "") => `${module}.${rest}`;
const KINDS = [
  [cap("drive"), "admin.audit.kind.files"],
  [cap("drive", "file.download"), "admin.audit.kind.downloads"],
  [cap("drive", "access."), "admin.audit.kind.sharing"],
  [cap("drive", "admin."), "admin.audit.kind.administration"],
  [cap("office"), "admin.audit.kind.office"],
  [cap("chat"), "admin.audit.kind.chat"],
  [cap("chat", "agent."), "admin.audit.kind.spaceAgents"],
  [cap("meet"), "admin.audit.kind.meet"],
  [cap("meet", "agent."), "admin.audit.kind.meetingAgents"],
  [cap("calendar"), "admin.audit.kind.calendar"],
  [cap("contacts"), "admin.audit.kind.contacts"],
  [cap("mail"), "admin.audit.kind.mail"],
  [cap("sites"), "admin.audit.kind.sites"],
  [cap("automation"), "admin.audit.kind.automation"],
  [cap("copilot"), "admin.audit.kind.copilot"],
  [cap("identity"), "admin.audit.kind.signIn"],
  [cap("identity", "saml."), "admin.audit.kind.samlSignIn"],
  [cap("identity", "delegation."), "admin.audit.kind.appointments"],
  [cap("identity", "activity."), "admin.audit.kind.agentUndo"],
  [cap("organization"), "admin.audit.kind.organization"],
  [cap("admin"), "admin.audit.kind.adminConsole"],
  [cap("admin", "export."), "admin.audit.kind.dataExport"],
  [cap("admin", "alert."), "admin.audit.kind.securityAlerts"],
] as const;

function parseAuditRoute(route?: string): URLSearchParams {
  if (!route) return new URLSearchParams();
  const idx = route.indexOf("?");
  return new URLSearchParams(idx >= 0 ? route.slice(idx + 1) : route);
}

/** A day of the date field as the start of that day where the administrator is, in milliseconds. */
const dayStart = (value: string) => value ? new Date(`${value}T00:00:00`).getTime() : undefined;

/** Offers a text as a file to keep, as a download from the page. */
function keep(name: string, mediaType: string, content: string) {
  const address = URL.createObjectURL(new Blob([content], { type: mediaType }));
  const link = Object.assign(document.createElement("a"), { href: address, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(address), 1000);
}

/**
 * Reporting › Audit and investigation: who did what, through what, and how it ended. It answers for a period and a
 * person or a file, by a kind of action, and exports what it shows as CSV or JSON (ENT-015).
 */
export function Audit({ route }: { route?: string } = {}) {
  const t = useT();
  const when = useWhen();
  const initial = useMemo(() => parseAuditRoute(route), [route]);
  const [records, setRecords] = useState<AuditRecord[]>();
  const [more, setMore] = useState(false);
  const [failure, setFailure] = useState("");
  const [outcome, setOutcome] = useState(() => initial.get("outcome") ?? "");
  const [search, setSearch] = useState(() => initial.get("capability") ?? "");
  const [queryText, setQueryText] = useState(() => initial.get("query") ?? "");
  const [kind, setKind] = useState(() => initial.get("kind") ?? "");
  const [person, setPerson] = useState(() => initial.get("actor") ?? "");
  const [file, setFile] = useState(() => initial.get("resource") ?? "");
  // The ids a person's activity shows for a task, an act and a grant: asked by one, the audit tells two tasks, one
  // act retried and one act shown twice apart (AGP-044).
  const [task, setTask] = useState(() => initial.get("task") ?? "");
  const [operation, setOperation] = useState(() => initial.get("operation") ?? "");
  const [grant, setGrant] = useState(() => initial.get("grant") ?? "");
  const [from, setFrom] = useState(() => initial.get("from") ?? "");
  const [to, setTo] = useState(() => initial.get("to") ?? "");
  const [exporting, setExporting] = useState(false);
  const [inspecting, setInspecting] = useState<AuditRecord>();
  useEffect(() => {
    if (!route) return;
    const params = parseAuditRoute(route);
    setOutcome(params.get("outcome") ?? "");
    setSearch(params.get("capability") ?? "");
    setQueryText(params.get("query") ?? "");
    setKind(params.get("kind") ?? "");
    setPerson(params.get("actor") ?? "");
    setFile(params.get("resource") ?? "");
    setTask(params.get("task") ?? "");
    setOperation(params.get("operation") ?? "");
    setGrant(params.get("grant") ?? "");
    setFrom(params.get("from") ?? "");
    setTo(params.get("to") ?? "");
  }, [route]);
  const page = 100;
  const filter = useMemo(() => {
    const start = dayStart(from);
    // The last day chosen is included: the period ends where the next day starts.
    const end = dayStart(to);
    return {
      ...(outcome ? { outcome } : {}), ...(search.trim() ? { capability: search.trim() } : {}),
      ...(queryText.trim() ? { query: queryText.trim() } : {}), ...(kind ? { kind } : {}),
      ...(person.trim() ? { actor: person.trim() } : {}), ...(file.trim() ? { resource: file.trim() } : {}),
      ...(task.trim() ? { task: task.trim() } : {}), ...(operation.trim() ? { operation: operation.trim() } : {}), ...(grant.trim() ? { grant: grant.trim() } : {}),
      ...(start !== undefined ? { from: start } : {}), ...(end !== undefined ? { to: end + 24 * 60 * 60 * 1000 } : {}),
    };
  }, [outcome, search, queryText, kind, person, file, task, operation, grant, from, to]);
  const load = useCallback((before?: string) => {
    capability<AuditRecord[]>("admin.audit.list", { ...filter, ...(before ? { before } : {}), limit: page })
      .then((found) => { setRecords((shown) => before ? [...(shown ?? []), ...found] : found); setMore(found.length === page); setFailure(""); })
      .catch((error: unknown) => setFailure(errorText(error)));
  }, [filter]);
  useEffect(() => load(), [load]);
  const download = (format: "csv" | "json") => {
    setExporting(true);
    capability<{ name: string; mediaType: string; content: string }>("admin.audit.export", { ...filter, format })
      .then((made) => keep(made.name, made.mediaType, made.content))
      .catch((error: unknown) => setFailure(errorText(error)))
      .finally(() => setExporting(false));
  };
  return <>
    <h1>{t("admin.audit.title")}</h1>
    <p className="ad-lead">{t("admin.audit.lead")}</p>
    <form className="ad-filters ad-audit-filters" onSubmit={(event) => { event.preventDefault(); load(); }}>
      <label className="ad-field">{t("admin.audit.from")}<input className="ad-input" aria-label={t("admin.audit.from")} type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.to")}<input className="ad-input" aria-label={t("admin.audit.to")} type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.person")}<input className="ad-input" aria-label={t("admin.audit.person")} placeholder={t("admin.audit.personHint")} value={person} onChange={(event) => setPerson(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.file")}<input className="ad-input" aria-label={t("admin.audit.file")} placeholder={t("admin.audit.fileHint")} value={file} onChange={(event) => setFile(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.task")}<input className="ad-input" aria-label={t("admin.audit.task")} placeholder={t("admin.audit.taskHint")} value={task} onChange={(event) => setTask(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.operation")}<input className="ad-input" aria-label={t("admin.audit.operation")} placeholder={t("admin.audit.operationHint")} value={operation} onChange={(event) => setOperation(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.grant")}<input className="ad-input" aria-label={t("admin.audit.grant")} placeholder={t("admin.audit.grantHint")} value={grant} onChange={(event) => setGrant(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.kind")}<select className="ad-input" aria-label={t("admin.audit.kind")} value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="">{t("admin.audit.anyKind")}</option>
        {KINDS.map(([prefix, label]) => <option key={prefix} value={prefix}>{t(label)}</option>)}
      </select></label>
      <label className="ad-field">{t("admin.audit.search")}<input className="ad-input" aria-label={t("admin.audit.search")} placeholder={t("admin.audit.searchHint")} value={queryText} onChange={(event) => setQueryText(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.capability")}<input className="ad-input" aria-label={t("admin.audit.capability")} placeholder={t("admin.audit.capabilityHint")} value={search} onChange={(event) => setSearch(event.target.value)}/></label>
      <label className="ad-field">{t("admin.audit.outcome")}<select className="ad-input" aria-label={t("admin.audit.outcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
        <option value="">{t("admin.audit.anyOutcome")}</option>
        {["done", "forbidden", "invalid_input", "not_found", "conflict", "unavailable", "internal"].map((code) => <option key={code} value={code}>{t(`admin.outcome.${code}`)}</option>)}
      </select></label>
      <div className="ad-audit-export">
        <button type="button" className="ad-button" disabled={exporting} onClick={() => download("csv")}>{t("admin.audit.exportCsv")}</button>
        <button type="button" className="ad-button" disabled={exporting} onClick={() => download("json")}>{t("admin.audit.exportJson")}</button>
      </div>
    </form>
    <p className="ad-hint">{t("admin.audit.copiesLeft")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!records && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {records && (records.length === 0 ? <p className="ad-message">{t("admin.audit.none")}</p> : <div className="ad-scroll"><table className="ad-table" aria-label={t("admin.audit.title")}>
      <thead><tr><th>{t("admin.audit.when")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.audit.capability")}</th><th>{t("admin.audit.about")}</th><th>{t("admin.audit.ids")}</th><th>{t("admin.audit.through")}</th><th>{t("admin.audit.outcome")}</th><th><span className="ad-hidden">{t("admin.audit.details")}</span></th></tr></thead>
      <tbody>{records.map((record) => <tr key={record.id}>
        <td>{when(record.at)}</td>
        <td>{record.actor.kind === "system" ? t("admin.audit.system") : record.delegation ? t("admin.audit.byApp", { person: record.actor.name, app: record.delegation.name })
          : record.actor.agent ? t("admin.audit.byApp", { person: record.actor.name, app: record.actor.agent.name }) : record.actor.name}</td>
        <td><code className="ad-code" title={record.correlationId ? t("admin.audit.chain", { id: record.correlationId }) : undefined}>{record.capability}</code></td>
        <td>{record.operation?.resource ? <button type="button" className="ad-link" onClick={() => setFile(record.operation!.resource!.id)}><code className="ad-code">{record.operation.resource.id}</code></button> : null}</td>
        <td className="ad-audit-ids">
          {record.task && <button type="button" className="ad-link" aria-label={t("admin.audit.taskOf", { id: record.task })} title={t("admin.audit.taskOf", { id: record.task })} onClick={() => setTask(record.task!)}><code className="ad-code">{record.task}</code></button>}
          {record.operationId && <button type="button" className="ad-link" aria-label={t("admin.audit.operationOf", { id: record.operationId })} title={t("admin.audit.operationOf", { id: record.operationId })} onClick={() => setOperation(record.operationId!)}><code className="ad-code">{record.operationId}</code></button>}
          {(record.delegation?.grant ?? record.operation?.appointment) && (() => {
            const grantId = (record.delegation?.grant ?? record.operation?.appointment)!;
            return <button type="button" className="ad-link" aria-label={t("admin.audit.grantOf", { id: grantId })} title={t("admin.audit.grantOf", { id: grantId })} onClick={() => setGrant(grantId)}><code className="ad-code">{grantId}</code></button>;
          })()}
        </td>
        <td>{t(`admin.channel.${record.channel}`)}</td>
        <td><span className={`ad-status${record.outcome === "done" ? "" : " refused"}`}>{t(`admin.outcome.${record.outcome}`)}</span></td>
        <td className="ad-row-actions"><button type="button" className="ad-button" onClick={() => setInspecting(record)}>{t("admin.audit.inspect")}</button></td>
      </tr>)}</tbody>
    </table></div>)}
    {more && records && <button type="button" className="ad-button ad-more" onClick={() => load(records[records.length - 1].id)}>{t("admin.more")}</button>}
    {inspecting && (
      <Dialog title={inspecting.capability} onClose={() => setInspecting(undefined)}>
        <dl className="ad-detail-list">
          <dt>{t("admin.audit.when")}</dt><dd>{when(inspecting.at)}</dd>
          <dt>{t("admin.audit.who")}</dt><dd>{inspecting.actor.name} (<code className="ad-code">{inspecting.actor.id}</code> · {inspecting.actor.kind})</dd>
          <dt>{t("admin.audit.through")}</dt><dd>{t(`admin.channel.${inspecting.channel}`)}</dd>
          <dt>{t("admin.audit.outcome")}</dt><dd>{t(`admin.outcome.${inspecting.outcome}`)}</dd>
          <dt>{t("admin.audit.requestId")}</dt><dd><code className="ad-code">{inspecting.requestId}</code></dd>
          {inspecting.correlationId && <><dt>{t("admin.audit.correlationId")}</dt><dd><code className="ad-code">{inspecting.correlationId}</code></dd></>}
          {inspecting.operation?.resource && <><dt>{t("admin.audit.about")}</dt><dd><code className="ad-code">{inspecting.operation.resource.type}: {inspecting.operation.resource.id}</code></dd></>}
          {inspecting.delegation && <><dt>{t("admin.audit.app")}</dt><dd>{inspecting.delegation.name} (<code className="ad-code">{inspecting.delegation.client}</code>)</dd></>}
        </dl>
        <div className="ad-actions">
          <button type="button" className="ad-button" onClick={() => { setPerson(inspecting.actor.id); setInspecting(undefined); }}>{t("admin.audit.filterActor")}</button>
          {inspecting.operation?.resource && <button type="button" className="ad-button" onClick={() => { setFile(inspecting.operation!.resource!.id); setInspecting(undefined); }}>{t("admin.audit.filterResource")}</button>}
          <button type="button" className="ad-button primary" onClick={() => setInspecting(undefined)}>{t("admin.dataExport.close")}</button>
        </div>
      </Dialog>
    )}
  </>;
}

/** Reporting › Tasks: the organization's tasks, and for the deployment's administrators its queues. */
export function Tasks() {
  const t = useT();
  const when = useWhen();
  const deployment = Boolean(useSession()?.principal?.scopes.includes("admin"));
  const [tasks, setTasks] = useState<TaskView[]>();
  const [queues, setQueues] = useState<QueueStats[]>();
  const [failure, setFailure] = useState("");
  const load = useCallback(() => {
    capability<TaskView[]>("admin.task.list", { limit: 200 }).then((found) => { setTasks(found); setFailure(""); }).catch((error: unknown) => setFailure(errorText(error)));
    if (deployment) capability<QueueStats[]>("admin.queue.list", {}).then(setQueues).catch(() => undefined);
  }, [deployment]);
  useEffect(() => {
    load();
    // What a task does changes while one looks at it.
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [load]);
  const act = (id: string, action: "cancel" | "retry") => {
    capability(`admin.task.${action}`, { id }).then(load).catch((error: unknown) => setFailure(errorText(error)));
  };
  return <>
    <h1>{t("admin.tasks.title")}</h1>
    <p className="ad-lead">{t("admin.tasks.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {queues && <section className="ad-section">
      <h2>{t("admin.tasks.queues")}</h2>
      <table className="ad-table" aria-label={t("admin.tasks.queues")}>
        <thead><tr><th>{t("admin.tasks.queue")}</th><th>{t("admin.tasks.waiting")}</th><th>{t("admin.tasks.running")}</th><th>{t("admin.tasks.failed")}</th><th>{t("admin.tasks.limits")}</th></tr></thead>
        <tbody>{queues.map(({ queue, counts, restingUntil }) => <tr key={queue.name}>
          <td><code className="ad-code">{queue.name}</code>{restingUntil && <span className="ad-status refused">{t("admin.tasks.resting")}</span>}</td>
          <td>{(counts.queued ?? 0) + (counts.waiting ?? 0) + (counts.retrying ?? 0)}</td>
          <td>{counts.running ?? 0}</td>
          <td>{counts.failed ?? 0}</td>
          <td>{t("admin.tasks.limitsOf", { concurrency: queue.concurrency, share: queue.organizationShare, waiting: queue.maxWaiting })}</td>
        </tr>)}</tbody>
      </table>
    </section>}
    {!tasks && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {tasks && (tasks.length === 0 ? <p className="ad-message">{t("admin.tasks.none")}</p> : <table className="ad-table" aria-label={t("admin.tasks.title")}>
      <thead><tr><th>{t("admin.tasks.what")}</th><th>{t("admin.tasks.state")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.tasks.asked")}</th><th>{t("admin.tasks.attempts")}</th><th><span className="ad-hidden">{t("admin.tasks.actions")}</span></th></tr></thead>
      <tbody>{tasks.map((task) => <tr key={task.id}>
        <td><code className="ad-code">{task.kind}</code>{task.error && <div className="ad-hint">{task.error.message}</div>}</td>
        <td><span className={`ad-status task-${task.state}`}>{t(`admin.task.state.${task.state}`)}</span>
          {task.position !== undefined && <div className="ad-hint">{t("admin.tasks.position", { position: task.position + 1 })}</div>}
          {task.waitingFor && <div className="ad-hint">{task.waitingFor}</div>}</td>
        <td>{task.actor.kind === "system" ? t("admin.audit.system") : task.actor.name}</td>
        <td>{when(task.createdAt)}</td>
        <td>{t("admin.tasks.attemptsOf", { attempts: task.attempts, most: task.maxAttempts })}</td>
        <td className="ad-row-actions">
          {!finished(task.state) && !task.cancelRequested && <button type="button" className="ad-button" onClick={() => act(task.id, "cancel")}>{t("admin.cancel")}</button>}
          {(task.state === "failed" || task.state === "cancelled") && <button type="button" className="ad-button" onClick={() => act(task.id, "retry")}>{t("admin.tasks.retry")}</button>}
        </td>
      </tr>)}</tbody>
    </table>)}
  </>;
}
