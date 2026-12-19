import type { ThreadTask } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowLeft } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import type { MentionTaskAnswer, MentionTaskView } from "@open-workspace/core/mention-task";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { chatApi } from "./api";
import { conversationHref, paneRoute, useHomePane } from "./home-pane";

export function taskPlace(route: string) {
  const match = /^\/chat\/([^/?]+)\/task\/([^/?]+)$/.exec(route.split("?")[0]);
  if (!match) return;
  try { return { view: "task" as const, conversation: decodeURIComponent(match[1]), id: decodeURIComponent(match[2]) }; }
  catch { return; }
}

function grantLink(task: MentionTaskView) {
  if (task.state !== "waiting_for_input" || task.waitReason !== "grant" || !task.grantUrl) return;
  try {
    const url = new URL(task.grantUrl, location.href);
    if (url.origin !== location.origin) return;
    if (url.pathname === routes.oauthAuthorize || url.pathname === location.pathname && url.hash.startsWith("#/authorize?")) return url.href;
  } catch { return; }
}

function GrantPrompt({ task }: { task: MentionTaskView }) {
  const t = useT();
  const href = grantLink(task);
  return href && <div className="ch-task-grant"><p>{t("chat.task.grantNeeded")}</p>
    <a href={href}>{t("chat.task.reviewAccess")}</a></div>;
}

function useMentionTask(id: string, conversation: string) {
  const t = useT();
  const unavailable = t("chat.task.unavailable");
  const [task, setTask] = useState<MentionTaskView>();
  const [error, setError] = useState("");
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const reading = ++version.current;
    try {
      const result = await chatApi.task(id);
      if (reading !== version.current) return;
      if (result.id !== id || result.conversation !== conversation) throw new Error(unavailable);
      setTask(result);
      setError("");
    } catch (failure) {
      if (reading === version.current) { setTask(undefined); setError(errorText(failure)); }
    }
  }, [id, conversation, unavailable]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { ++version.current; window.removeEventListener("focus", refresh); };
  }, [refresh]);
  useLiveEvents(["chat.message.*", "automation.mentiontask.changed", "workspace.task.*", "authorization.*"], (event) => {
    const data = event.data as { conversation?: string; thread?: string; id?: string };
    if (event.module === "authorization") { setTask(undefined); void refresh(); }
    else if (data.id === id || data.conversation === conversation && (!task || data.thread === task.thread)) void refresh();
  }, () => { setTask(undefined); void refresh(); });
  return { task: task?.id === id && task.conversation === conversation ? task : undefined, error, refresh };
}

/** Grant instructions are requested as the author. The thread's public state carries no consent address. */
function ThreadGrant({ id, conversation, me }: { id: string; conversation: string; me: string }) {
  const { task } = useMentionTask(id, conversation);
  return task?.author === me && <GrantPrompt task={task}/>;
}

function TaskStatus({ state, canCancel, onCancel, children }: {
  state: ThreadTask["state"]; canCancel: boolean; onCancel(): Promise<void>; children?: ReactNode;
}) {
  const t = useT();
  const [request, setRequest] = useState<"sending" | "requested">();
  const [error, setError] = useState("");
  const active = state === "queued" || state === "running" || state === "waiting_for_input";
  async function cancel() {
    setRequest("sending");
    setError("");
    try { await onCancel(); setRequest("requested"); }
    catch (failure) { setError(errorText(failure)); setRequest(undefined); }
  }
  return <div className="ch-task" role="group" aria-label={t("chat.task.status")}>
    <span role="status">{t(`chat.task.${state}`)}</span>
    {children}
    {active && canCancel && <button type="button" className="ch-follow" disabled={Boolean(request)} onClick={() => void cancel()}>
      {request === "requested" ? t("chat.task.cancelRequested") : t("chat.task.cancel")}</button>}
    {error && <span className="ch-error" role="alert">{error}</span>}
  </div>;
}

export function ThreadTaskStatus({ conversation, task, me, onCancel }: {
  conversation: string; task: ThreadTask; me: string; onCancel(id: string): Promise<void>;
}) {
  const t = useT();
  const inHome = useHomePane();
  return <TaskStatus state={task.state} canCancel={task.requester === me && task.canCancel} onCancel={() => onCancel(task.task)}>
    <a href={"#" + paneRoute(`/chat/${encodeURIComponent(conversation)}/task/${encodeURIComponent(task.task)}`, inHome)}>
      {task.state === "completed" ? t("chat.task.viewAnswer") : t("chat.task.open")}</a>
    {task.state === "waiting_for_input" && task.requester === me && <ThreadGrant id={task.task} conversation={conversation} me={me}/>}
    {task.state === "completed" && task.kept && <span className="ch-task-kept">{t(`chat.task.kept.${task.kept}`)}</span>}
  </TaskStatus>;
}

function AnswerForm({ id, ask, onAnswered }: { id: string; ask?: string; onAnswered(): Promise<void> }) {
  const t = useT();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(reply: MentionTaskAnswer) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await chatApi.answerTask(reply); setAnswer(""); }
    catch (failure) { setError(errorText(failure)); }
    finally { await onAnswered(); setBusy(false); }
  }
  return <>
    {ask ? <div className="ch-task">
      <button type="button" className="ch-follow" disabled={busy} onClick={() => void submit({ id, ask, allow: true })}>{t("chat.task.allow")}</button>
      <button type="button" className="ch-follow" disabled={busy} onClick={() => void submit({ id, ask, allow: false })}>{t("chat.task.decline")}</button>
    </div> : <form onSubmit={(event) => { event.preventDefault(); if (answer.trim()) void submit({ id, answer: answer.trim() }); }}>
      <textarea aria-label={t("chat.task.yourAnswer")} rows={2} value={answer} onChange={(event) => setAnswer(event.target.value)}/>
      <button className="ch-follow" type="submit" disabled={busy || !answer.trim()}>{t("chat.task.sendAnswer")}</button>
    </form>}
    {error && <p className="ch-error" role="alert">{error}</p>}
  </>;
}

export function TaskView({ conversation, id, me }: { conversation: string; id: string; me: string }) {
  const t = useT();
  const { task, error, refresh } = useMentionTask(id, conversation);
  const inHome = useHomePane();
  const requester = me === task?.author;
  const question = task?.ask?.question ?? task?.question;
  const canAnswer = requester && task?.waitReason === "input";
  return <section className="ch-panel ch-task-view" aria-label={t("chat.task.details")}>
    <header className="ch-conversation-head">
      <a className="ch-icon-button" href={conversationHref({ conversation, thread: task?.thread }, inHome)} aria-label={t("chat.task.back")} title={t("chat.task.back")}><ArrowLeft size={20}/></a>
      <div className="ch-conversation-title"><h1>{t("chat.task.details")}</h1></div>
    </header>
    <div className="ch-task-content">
      {error && <p role="alert">{error} <button type="button" className="ch-follow" onClick={refresh}>{t("chat.retry")}</button></p>}
      {!task && !error && <LoadingBar label={t("chat.loading")}/>}
      {task && <>
        <TaskStatus state={task.state} canCancel={requester && task.canCancel === true} onCancel={async () => { await chatApi.cancelTask(id); refresh(); }}/>
        {task.reason && <p dir="auto">{task.reason}</p>}
        {requester && <GrantPrompt task={task}/>}
        {task.read && task.read.length > 0 && <section><h2>{t("chat.task.read")}</h2>
          <ul>{task.read.map((resource, index) => <li key={index}><span>{resource.id}</span> <small>{resource.type}</small></li>)}</ul></section>}
        {task.answer && <section><h2>{t("chat.task.answer")}</h2><p dir="auto">{task.answer}</p></section>}
        {task.state === "waiting_for_input" && (question || canAnswer) && <section><h2>{t("chat.task.question")}</h2>
          {question && <p dir="auto">{question}</p>}
          {canAnswer && <AnswerForm key={task.ask?.id ?? question} id={id} ask={task.ask?.id} onAnswered={refresh}/>}</section>}
      </>}
    </div>
  </section>;
}
