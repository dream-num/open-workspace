import { useCallback, useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { finished, type TaskView } from "@open-workspace/core/task";

/*
 * Reporting (W7, W14): the organization's audit log, and its tasks with the deployment's queues. They take the
 * places the console kept for them (console.tsx) and call Admin's capabilities (modules/admin/server/work.ts).
 */

interface AuditRecord {
  id: string; at: number; actor: { id: string; name: string; kind: string }; channel: string; capability: string; outcome: string; requestId: string; correlationId?: string; taskId?: string;
  /** The app the person acted through. */
  delegation?: { client: string; name: string };
}
interface QueueStats { queue: { name: string; concurrency: number; maxWaiting: number; organizationShare: number }; counts: Record<string, number>; runningHere: number; restingUntil?: number }

function useWhen() {
  const locale = useLocale();
  return (time: number) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(time);
}

/** Reporting › Audit and investigation: who did what, through what, and how it ended. */
export function Audit() {
  const t = useT();
  const when = useWhen();
  const [records, setRecords] = useState<AuditRecord[]>();
  const [more, setMore] = useState(false);
  const [failure, setFailure] = useState("");
  const [outcome, setOutcome] = useState("");
  const [search, setSearch] = useState("");
  const page = 100;
  const load = useCallback((before?: string) => {
    capability<AuditRecord[]>("admin.audit.list", { ...(outcome ? { outcome } : {}), ...(search.trim() ? { capability: search.trim() } : {}), ...(before ? { before } : {}), limit: page })
      .then((found) => { setRecords((shown) => before ? [...(shown ?? []), ...found] : found); setMore(found.length === page); setFailure(""); })
      .catch((error: unknown) => setFailure(errorText(error)));
  }, [outcome, search]);
  useEffect(() => load(), [load]);
  return <>
    <h1>{t("admin.audit.title")}</h1>
    <p className="ad-lead">{t("admin.audit.lead")}</p>
    <form className="ad-filters" onSubmit={(event) => { event.preventDefault(); load(); }}>
      <input className="ad-input" aria-label={t("admin.audit.capability")} placeholder={t("admin.audit.capabilityHint")} value={search} onChange={(event) => setSearch(event.target.value)}/>
      <select className="ad-input" aria-label={t("admin.audit.outcome")} value={outcome} onChange={(event) => setOutcome(event.target.value)}>
        <option value="">{t("admin.audit.anyOutcome")}</option>
        {["done", "forbidden", "invalid_input", "not_found", "conflict", "unavailable", "internal"].map((code) => <option key={code} value={code}>{t(`admin.outcome.${code}`)}</option>)}
      </select>
    </form>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {!records && !failure && <p className="ad-message" role="status">{t("admin.loading")}</p>}
    {records && (records.length === 0 ? <p className="ad-message">{t("admin.audit.none")}</p> : <table className="ad-table" aria-label={t("admin.audit.title")}>
      <thead><tr><th>{t("admin.audit.when")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.audit.capability")}</th><th>{t("admin.audit.through")}</th><th>{t("admin.audit.outcome")}</th></tr></thead>
      <tbody>{records.map((record) => <tr key={record.id}>
        <td>{when(record.at)}</td>
        <td>{record.actor.kind === "system" ? t("admin.audit.system") : record.delegation ? t("admin.audit.byApp", { person: record.actor.name, app: record.delegation.name }) : record.actor.name}</td>
        <td><code className="ad-code" title={record.correlationId ? t("admin.audit.chain", { id: record.correlationId }) : undefined}>{record.capability}</code></td>
        <td>{t(`admin.channel.${record.channel}`)}</td>
        <td><span className={`ad-status${record.outcome === "done" ? "" : " refused"}`}>{t(`admin.outcome.${record.outcome}`)}</span></td>
      </tr>)}</tbody>
    </table>)}
    {more && records && <button type="button" className="ad-button ad-more" onClick={() => load(records[records.length - 1].id)}>{t("admin.more")}</button>}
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
