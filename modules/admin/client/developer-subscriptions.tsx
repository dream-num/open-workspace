import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { useCallback, useEffect, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayFormats } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import type { DeliveryView, SubscriptionView } from "@open-workspace/core/subscription";
import { finished, type TaskView } from "@open-workspace/core/task";

const limit = 50;

/** Both lists use the last row's id as their cursor. Refreshing returns to the newest page. */
function usePages<T extends { id: string }>(load: (before?: string) => Promise<T[]>) {
  const [rows, setRows] = useState<T[]>();
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState<{ before?: string }>({});
  const request = useCallback((before?: string) => {
    setBusy(true);
    setFailure(undefined);
    setPage({ before });
  }, []);
  useEffect(() => {
    let active = true;
    void load(page.before).then((found) => {
      if (!active) return;
      setRows((shown) => page.before ? [...shown ?? [], ...found] : found);
      setHasMore(found.length === limit);
    }).catch((error: unknown) => { if (active) setFailure(errorText(error)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load, page]);
  return { rows, busy, failure, hasMore, request };
}

function SubscriptionState({ subscription }: { subscription: SubscriptionView }) {
  const t = useT();
  return <>
    <span className={`ad-status${subscription.state === "active" ? "" : " not_loaded"}`}>{t(`admin.developer.subscription.${subscription.state}`)}</span>
    {subscription.paused && <p className="ad-hint">{subscription.paused.message}</p>}
  </>;
}

const subscriptionPage = (before?: string) => callCapability<SubscriptionView[]>("workspace.subscription.list", { kind: "subscription", before, limit });

function SubscriptionList({ root }: { root: string }) {
  const t = useT();
  const { rows, busy, failure, hasMore, request } = usePages(subscriptionPage);
  return <section className="ad-section">
    <h2>{t("admin.developer.subscriptions")}</h2>
    {failure && <p className="ad-error" role="alert">{failure}<button type="button" className="ad-button" onClick={() => request()}>{t("admin.reload")}</button></p>}
    {!rows && busy && <LoadingBar label={t("admin.loading")}/>}
    {rows && (rows.length ? <div className="ad-developer-scroll">
      <table className="ad-table ad-records ad-developer-subscriptions" aria-label={t("admin.developer.subscriptions")}>
        <thead><tr><th>{t("admin.developer.destination")}</th><th>{t("admin.developer.owner")}</th>
          <th>{t("admin.developer.eventTypes")}</th><th>{t("admin.tasks.state")}</th></tr></thead>
        <tbody>{rows.map((subscription) => <tr key={subscription.id}>
          <td className="ad-record-title"><a href={`${root}/${subscription.id}`}>{subscription.description || subscription.address}</a>
            {subscription.description && <p className="ad-hint">{subscription.address}</p>}</td>
          <td data-label={t("admin.developer.owner")}><PersonChip id={subscription.owner.user.id} name={subscription.owner.user.name} size={22}/>{subscription.owner.app && <p className="ad-hint">{subscription.owner.app.name}</p>}</td>
          <td data-label={t("admin.developer.eventTypes")}><code className="ad-code">{subscription.types.join(", ")}</code></td>
          <td className="ad-record-status"><SubscriptionState subscription={subscription}/></td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="ad-message">{t("admin.developer.noSubscriptions")}</p>)}
    {hasMore && rows && <button type="button" className="ad-button ad-more" disabled={busy} onClick={() => request(rows.at(-1)?.id)}>{t("admin.more")}</button>}
  </section>;
}

function SubscriptionDetail({ id }: { id: string }) {
  const t = useT();
  const locale = useLocale();
  const when = (time: number) => displayFormats()?.dateTime(time, { dateStyle: "medium", timeStyle: "short" })
    ?? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
  const [subscription, setSubscription] = useState<SubscriptionView>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [task, setTask] = useState<TaskView>();
  const [pollFailure, setPollFailure] = useState<string>();
  const loadAttempts = useCallback((before?: string) => callCapability<DeliveryView[]>("workspace.delivery.list", { subscription: id, before, limit }), [id]);
  const { rows, busy: loadingAttempts, failure: attemptsFailure, hasMore, request: requestAttempts } = usePages(loadAttempts);
  const polling = task && !finished(task.state) ? task.id : undefined;
  useEffect(() => {
    let active = true;
    void callCapability<SubscriptionView>("workspace.subscription.get", { id }).then((found) => { if (active) setSubscription(found); })
      .catch((error: unknown) => { if (active) setFailure(errorText(error)); });
    return () => { active = false; };
  }, [id]);
  useEffect(() => {
    if (!polling) return;
    let active = true;
    let timer: number;
    const check = async () => {
      try {
        const found = await callCapability<TaskView>("workspace.task.get", { id: polling });
        if (!active) return;
        setPollFailure(undefined);
        setTask(found);
        if (finished(found.state)) { requestAttempts(); return; }
      } catch (error) {
        if (!active) return;
        setPollFailure(errorText(error));
        if (error instanceof CapabilityRefusal && ["not_found", "forbidden", "unauthenticated"].includes(error.code)) {
          setTask(undefined);
          return;
        }
      }
      timer = window.setTimeout(() => void check(), 1500);
    };
    timer = window.setTimeout(() => void check(), 500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [polling, requestAttempts]);

  async function act(action: "pause" | "resume" | "test") {
    setBusy(true);
    setFailure(undefined);
    try {
      if (action === "test") {
        setPollFailure(undefined);
        const asked = await callCapability<TaskView>("workspace.subscription.test", { id });
        setTask(asked);
        if (finished(asked.state)) requestAttempts();
      } else {
        setSubscription(await callCapability<SubscriptionView>("workspace.subscription.update", { id, state: action === "pause" ? "paused" : "active" }));
      }
    } catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  }

  if (!subscription) return failure ? <p className="ad-error" role="alert">{failure}</p> : <LoadingBar label={t("admin.loading")}/>;
  const testDelivered = (task?.output as { delivered?: boolean } | undefined)?.delivered === true;
  const testMessage = polling ? "admin.developer.testPending"
    : task?.state === "cancelled" ? "admin.task.state.cancelled"
      : testDelivered ? "admin.developer.testDelivered" : "admin.developer.testFailed";
  return <>
    <section className="ad-section">
      <h2>{subscription.description || subscription.address}</h2>
      {subscription.description && <p className="ad-hint">{subscription.address}</p>}
      <p className="ad-developer-event-types"><code className="ad-code">{subscription.types.join(", ")}</code></p>
      <SubscriptionState subscription={subscription}/>
      {subscription.kind === "subscription" && <div className="ad-actions ad-developer-actions">
        {subscription.state === "active" && <button type="button" className="ad-button" disabled={busy} onClick={() => void act("pause")}>{t("admin.developer.pause")}</button>}
        {subscription.state === "paused" && <button type="button" className="ad-button" disabled={busy} onClick={() => void act("resume")}>{t("admin.developer.resume")}</button>}
        <button type="button" className="ad-button" disabled={busy || Boolean(polling)} onClick={() => void act("test")}>{t("admin.developer.sendTest")}</button>
      </div>}
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      {pollFailure && <p className="ad-error" role="alert">{pollFailure}</p>}
      {task && <p className="ad-message" role="status">{t(testMessage)}
        {task.error && <> {task.error.message}</>}</p>}
    </section>
    <section className="ad-section">
      <div className="ad-developer-section-heading">
        <h2>{t("admin.developer.deliveries")}</h2>
        <button type="button" className="ad-button" disabled={loadingAttempts} onClick={() => requestAttempts()}>{t("admin.developer.refreshDeliveries")}</button>
      </div>
      {attemptsFailure && <p className="ad-error" role="alert">{attemptsFailure}</p>}
      {!rows && loadingAttempts && <LoadingBar label={t("admin.loading")}/>}
      {rows && (rows.length ? <div className="ad-developer-scroll">
        <table className="ad-table ad-records ad-developer-deliveries" aria-label={t("admin.developer.deliveries")}>
          <thead><tr><th>{t("admin.audit.when")}</th><th>{t("admin.developer.eventType")}</th>
            <th>{t("admin.developer.attempt")}</th><th>{t("admin.audit.outcome")}</th><th>{t("admin.developer.httpStatus")}</th></tr></thead>
          <tbody>{rows.map((attempt) => <tr key={attempt.id}>
            <td className="ad-record-title">{when(attempt.at)}</td>
            <td data-label={t("admin.developer.eventType")}><code className="ad-code">{attempt.type}</code><p className="ad-hint ad-developer-event-id">{attempt.event}</p>
              {attempt.test && <p className="ad-hint">{t("admin.developer.testDelivery")}</p>}</td>
            <td data-label={t("admin.developer.attempt")}>{attempt.attempt}</td>
            <td className="ad-record-status"><span className={`ad-status${attempt.outcome === "delivered" ? "" : attempt.outcome === "retrying" ? " task-retrying" : " refused"}`}>
              {t(`admin.developer.delivery.${attempt.outcome}`)}
            </span>{attempt.error && <p className="ad-hint">{attempt.error}</p>}
              {attempt.retryAt !== undefined && <p className="ad-hint">{t("admin.developer.retryAt", { time: when(attempt.retryAt) })}</p>}</td>
            <td data-label={t("admin.developer.httpStatus")}>{attempt.status ?? t("admin.developer.noStatus")}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="ad-message">{t("admin.developer.noDeliveries")}</p>)}
      {hasMore && rows && <button type="button" className="ad-button ad-more" disabled={loadingAttempts} onClick={() => requestAttempts(rows.at(-1)?.id)}>{t("admin.more")}</button>}
    </section>
  </>;
}

export function Subscriptions({ root, id }: { root: string; id?: string }) {
  const t = useT();
  return id ? <>
    <a className="ad-developer-back" href={root}>{t("admin.developer.allSubscriptions")}</a>
    <SubscriptionDetail key={id} id={id}/>
  </> : <SubscriptionList root={root}/>;
}
