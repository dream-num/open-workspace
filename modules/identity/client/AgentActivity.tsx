import { activityCalendar, displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState } from "react";
import type { ActivityStep, ActivityTask } from "@open-workspace/core/agent-activity";
import { callCapability, capabilityText } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { embedded, UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ExternalLink, Undo2 } from "@open-workspace/client-core/ui/icons";

/*
 * What agents did, by task, in sentences a person reads (AGP-042): "Today at 10:32, OpenClaw did this for you: Edit
 * Quote A. It is done. One step waits for an answer." Opened, a task says who started it, which agent did it, for whom
 * and from where, and each step: what it was, on what, under which grant, how it ended and why, and where the result
 * is. Undo is offered only where the step says its capability declares one; what cannot be undone says that it stands.
 * The task, operation and grant ids are the ones Admin's audit shows (AGP-044). The same list serves a person's own
 * agents (AgentsPage.tsx) and, for administrators, a service account's (ServiceAccounts.tsx).
 */

type Translate = ReturnType<typeof useT>;

/** Where a resource opens, when this page knows the place: it opens there under the reader's access, or not at all. */
function hrefOf(resource: ActivityStep["resource"]): string | undefined {
  if (resource && /^drive\.(file|folder)$/.test(resource.type)) return `/d/${encodeURIComponent(resource.id)}`;
  return undefined;
}

/**
 * A step in words: its acts on what it names, or what was said of it when it names nothing it may show: the agent's
 * module's own words, "Run Send the contract to finance", or the capability's first sentence. What cannot be named
 * is never shown by its kind's code: the step's details give the kind and id.
 */
export function stepPhrase(t: Translate, locale: string, step: Pick<ActivityStep, "acts" | "resource" | "title">): string {
  if (!step.resource?.name || !step.acts.length) return capabilityText(t, step.title);
  const resource = embedded(step.resource.name);
  const phrases = step.acts.map(({ act }) => {
    const key = `workspace.grantAct.${act}`;
    const text = t(key, { form: "row", resource });
    return text === key ? t("workspace.grantAct.other", { form: "row", resource }) : text;
  });
  return new Intl.ListFormat(locale, { type: "conjunction" }).format([...new Set(phrases)]);
}

function useWhen() {
  const t = useT();
  const locale = useLocale();
  return {
    locale,
    /** "Today at 10:32", or the day and the time. */
    spoken(at: number) {
      const time = displayDate(at, locale, { timeStyle: "short" });
      const calendar = activityCalendar();
      return calendar.day(at) === calendar.today ? t("identity.agents.todayAt", { time }) : displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" });
    },
    exact: (at: number) => displayDate(at, locale, { dateStyle: "medium", timeStyle: "medium" }),
  };
}

/** The task as one or two sentences: what was done for whom, then how its steps stand. */
function sentenceOf(t: Translate, locale: string, when: string, task: ActivityTask): string {
  const [first, ...rest] = task.steps;
  const one = first ? stepPhrase(t, locale, first) : "";
  const what = rest.length ? t("identity.agents.task.andMore", { what: one, count: rest.length }) : one;
  const lead = t(task.for === "organization" ? "identity.agents.task.organization" : "identity.agents.task.person", { when, agent: embedded(task.agent.name), what });
  const counted = (["done", "waiting", "refused", "failed", "decided"] as const)
    .map((outcome) => [outcome, task.steps.filter((step) => step.outcome === outcome).length] as const)
    .filter(([, count]) => count > 0).map(([outcome, count]) => t(`identity.agents.task.${outcome}`, { count }));
  return [lead, ...counted, ...(task.state === "running" ? [t("identity.agents.task.running")] : [])].join(" ");
}

function Step({ step, undo, busy, onUndo }: { step: ActivityStep; undo: boolean; busy: boolean; onUndo(): void }) {
  const t = useT();
  const { locale, exact } = useWhen();
  const phrase = stepPhrase(t, locale, step);
  const undone = step.undo.undoneAt !== undefined;
  const link = hrefOf(step.resource);
  const level = (name: string) => { const key = `identity.agents.level.${name}`; const text = t(key); return text === key ? name : text; };
  return <li className="ma-step">
    <div className="ma-step-head">
      <strong><UserText>{phrase}</UserText></strong>
      <span className="ma-chip" data-state={undone ? "undone" : step.outcome}>{t(`identity.agents.state.${undone ? "undone" : step.outcome}`)}</span>
    </div>
    <p className="ma-note">{exact(step.at)}</p>
    {step.resolution && <p>{t(`identity.agents.step.why.${step.resolution}`)}</p>}
    {step.reason && <p><UserText>{step.reason}</UserText></p>}
    {step.code && !step.resolution && !step.reason && <p>{t("identity.agents.step.code", { code: step.code })}</p>}
    {step.rule && <p className="ma-note">{t("identity.agents.step.rule", { rule: step.rule.key, level: level(step.rule.level) })}</p>}
    {step.trusted && <p className="ma-note">{t("identity.agents.step.trusted")}</p>}
    {step.request && <p>{t("identity.agents.step.request", { request: step.request })}</p>}
    {step.attempts > 1 && <p>{t("identity.agents.step.attempts", { count: step.attempts })}</p>}
    {step.queued && <p className="ma-note">{step.queued.state ? t("identity.agents.step.queuedState", { task: step.queued.task, state: step.queued.state }) : t("identity.agents.step.queued", { task: step.queued.task })}</p>}
    {step.reaches?.map((reach) => <p key={reach} className="ma-note">{t(`identity.agents.step.reaches.${reach}`)}</p>)}
    {step.recipients?.length ? <p className="ma-note">{t("identity.agents.step.recipients", { names: step.recipients.map(embedded).join(", ") })}</p> : null}
    {step.outside && <p className="ma-note">{t("identity.agents.step.outside", { connection: step.outside })}</p>}
    {step.sources?.length ? <p className="ma-note">{t("identity.agents.step.sources", { count: step.sources.length })}</p> : null}
    {step.revision !== undefined && <p className="ma-note">{t("identity.agents.step.revision", { revision: step.revision })}</p>}
    <dl className="ma-ids">
      {step.capability && <><dt>{t("identity.agents.step.capability")}</dt><dd><code>{step.capability}</code></dd></>}
      {step.resource && !step.resource.name && <><dt>{t("identity.agents.step.resource")}</dt><dd><code>{step.resource.type} · {step.resource.id}</code></dd></>}
      <dt>{t("identity.agents.operationId")}</dt><dd><code>{step.operation}</code></dd>
      <dt>{t("identity.agents.grantId")}</dt>
      <dd>{step.grant ? <><code>{step.grant.id}</code> {step.grant.items.length > 0 && <span title={step.grant.items.join(", ")}>{t("identity.agents.grantItems", { count: step.grant.items.length })}</span>}</> : t("identity.agents.underRules")}</dd>
    </dl>
    <div className="ma-step-actions">
      {link && step.outcome === "done" && !undone && <a className="ma-link" href={link}><ExternalLink size={16}/>{t("identity.agents.step.open", { name: step.resource?.name ? embedded(step.resource.name) : t("identity.agents.step.result") })}</a>}
      {undo && step.undo.available && <button type="button" className="secondary" disabled={busy} aria-label={t("identity.agents.undoOf", { what: phrase })} onClick={onUndo}><Undo2 size={18}/>{t("identity.agents.undo")}</button>}
    </div>
    {undone && <p className="ma-note">{t("identity.agents.undone", { date: exact(step.undo.undoneAt!) })}</p>}
    {step.outcome === "done" && !step.undo.available && !undone && <p className="ma-note">{t("identity.agents.noUndo")}</p>}
  </li>;
}

function Task({ task, undo, busy, onUndo }: { task: ActivityTask; undo: boolean; busy: boolean; onUndo(step: ActivityStep): void }) {
  const t = useT();
  const { locale, spoken } = useWhen();
  const fromKey = `identity.agents.from.${task.from.kind}`;
  const from = task.from.name ? t("identity.agents.fromNamed", { from: t(fromKey), name: embedded(task.from.name) }) : t(fromKey);
  return <li className="ma-task">
    <details>
      <summary>
        <span className="ma-sentence"><UserText>{sentenceOf(t, locale, spoken(task.endedAt), task)}</UserText></span>
        <span className="ma-chip" data-state={task.state}>{t(`identity.agents.state.${task.state}`)}</span>
      </summary>
      <dl className="ma-facts">
        <dt>{t("identity.agents.startedBy")}</dt><dd><UserText>{task.startedBy.name}</UserText></dd>
        <dt>{t("identity.agents.doneBy")}</dt><dd><UserText>{task.agent.name}</UserText></dd>
        <dt>{t("identity.agents.for")}</dt><dd>{t(`identity.agents.for.${task.for}`)}</dd>
        <dt>{t("identity.agents.from")}</dt><dd>{from}</dd>
        {task.skill && <><dt>{t("identity.agents.skill")}</dt><dd><UserText>{task.skill.name}</UserText></dd></>}
        {task.place && <>
          <dt>{t("identity.agents.place")}</dt>
          <dd><UserText>{task.place.name ?? task.place.id}</UserText></dd>
          {task.place.appointedBy && <><dt>{t("identity.agents.appointedBy")}</dt><dd><UserText>{task.place.appointedBy.name}</UserText></dd></>}
          {task.place.delegation && <><dt>{t("identity.agents.delegationId")}</dt><dd><code>{task.place.delegation}</code></dd></>}
        </>}
        <dt>{t("identity.agents.taskId")}</dt><dd><code>{task.id}</code></dd>
      </dl>
      <ol className="ma-steps" aria-label={t("identity.agents.steps")}>
        {task.steps.map((step) => <Step key={step.operation} step={step} undo={undo} busy={busy} onUndo={() => onUndo(step)}/>)}
      </ol>
    </details>
  </li>;
}

export type ReadTasks = (input: { task?: string; before?: string }) => Promise<{ tasks: ActivityTask[]; next?: string }>;

/**
 * A list of tasks from whichever capability answers them: a person's own, with undo, or a service account's for its
 * administrators, without. `read` must keep its identity while what it reads stays the same.
 */
export function ActivityList({ read, undo, empty, label }: { read: ReadTasks; undo: boolean; empty: string; label: string }) {
  const t = useT();
  const [tasks, setTasks] = useState<ActivityTask[]>();
  const [next, setNext] = useState<string>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [placeFilter, setPlaceFilter] = useState<"all" | "places">("all");
  const load = useCallback((before?: string) => {
    read(before ? { before } : {}).then((found) => {
      setTasks((shown) => before ? [...shown ?? [], ...found.tasks.filter((task) => !shown?.some((each) => each.id === task.id))] : found.tasks);
      setNext(found.next);
      setFailure("");
    }, (error: unknown) => setFailure(errorText(error)));
  }, [read]);
  useEffect(() => { setTasks(undefined); load(); }, [load]);
  async function undoStep(task: ActivityTask, step: ActivityStep) {
    setBusy(true);
    setFailure("");
    try {
      await callCapability("identity.activity.undo", { operation: step.operation });
      // The task is read again, so that what the page says is what the record says.
      const { tasks: [fresh] } = await read({ task: task.id });
      setTasks((shown) => shown?.map((each) => each.id === task.id && fresh ? fresh : each));
    } catch (error) { setFailure(errorText(error)); }
    setBusy(false);
  }
  const hasPlaces = Boolean(tasks?.some((task) => task.place));
  const visible = tasks && placeFilter === "places" ? tasks.filter((task) => Boolean(task.place)) : tasks;
  return <>
    {failure && <p className="ca-error" role="alert">{t(failure)}</p>}
    {!tasks && !failure && <LoadingBar label={t("identity.agents.loading")}/>}
    {hasPlaces && <div className="ca-row" role="group" aria-label={t("identity.agents.filterPlace")}>
      <button type="button" className={placeFilter === "all" ? "primary" : "secondary"} onClick={() => setPlaceFilter("all")}>{t("identity.agents.filterAll")}</button>
      <button type="button" className={placeFilter === "places" ? "primary" : "secondary"} onClick={() => setPlaceFilter("places")}>{t("identity.agents.filterPlaces")}</button>
    </div>}
    {visible && !visible.length && <p className="ca-row">{empty}</p>}
    {visible && visible.length > 0 && <ul className="ma-tasks" aria-label={label}>
      {visible.map((task) => <Task key={task.id} task={task} undo={undo} busy={busy} onUndo={(step) => void undoStep(task, step)}/>)}
    </ul>}
    {next && <div className="ca-row"><button type="button" className="text-button" onClick={() => load(next)}>{t("identity.agents.activity.more")}</button></div>}
  </>;
}
