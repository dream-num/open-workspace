import { useEffect, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff, type AppManifest, type AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { translateParts, useT } from "@open-workspace/client-core/i18n";
import { WorkspaceMark } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { platformTaskCapabilities as ops, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import { platformName } from "./chat-platform-name";

const faces = {
  queued: "thinking", running: "working", waiting: "waiting", retrying: "waiting", waiting_for_input: "waiting",
  cancelling: "working", done: "done", failed: "blocked", cancelled: "idle",
} as const;

function Task({ id, agent }: { id?: string; agent?: AppManifest }) {
  const t = useT();
  const [task, setTask] = useState<PlatformTaskView>();
  // The approval answered here: the task shows its question until the run, woken, goes on.
  const [answered, setAnswered] = useState<string>();
  const [busy, setBusy] = useState(false);
  // The kept answer was posted from here: the page says so until the task ends.
  const [posted, setPosted] = useState(false);
  const [error, setError] = useState<string>();
  const ended = task?.state === "done" || task?.state === "failed" || task?.state === "cancelled";
  // The page decides an approval once; a question without one is only shown.
  const asking = task?.state === "waiting_for_input" && task.ask !== undefined && task.ask !== answered;

  useEffect(() => {
    if (id === undefined) return;
    if (!id) { setError("missing"); return; }
    if (busy || ended) return;
    let active = true;
    let timer: number;
    async function load() {
      try {
        const next = await callCapability<PlatformTaskView>(ops.get.id, { id });
        if (!active) return;
        setTask(next);
        timer = window.setTimeout(load, 1000);
      } catch (cause) {
        if (!active) return;
        setTask(undefined);
        setError(cause instanceof CapabilityRefusal && cause.code === "not_found" ? "missing" : "loadFailed");
      }
    }
    void load();
    return () => { active = false; window.clearTimeout(timer); };
  }, [id, busy, ended]);

  async function act(action: "allow" | "decline" | "cancel" | "post") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const ask = task?.ask;
      const next = action === "post" ? await callCapability<PlatformTaskView>(ops.post.id, { id })
        : await callCapability<PlatformTaskView>(action === "cancel" ? ops.cancel.id : ops.answer.id,
          action === "cancel" ? { id } : { id, ask, allow: action === "allow" });
      setTask(next);
      if (action === "post") setPosted(true);
      else if (action !== "cancel") setAnswered(ask);
    } catch (cause) {
      if (cause instanceof CapabilityRefusal && cause.code === "not_found") { setTask(undefined); setError("missing"); }
      else setError(cause instanceof CapabilityRefusal && cause.code === "not_configured" ? "answerUnavailable"
        : cause instanceof CapabilityRefusal && cause.code === "conflict" && action !== "cancel" ? "answerChanged" : "actionFailed");
    } finally { setBusy(false); }
  }

  function status(current: PlatformTaskView) {
    if (current.answer !== undefined && current.state === "cancelled") return t("identity.platformTask.kept");
    if (current.post && !posted) return t("identity.platformTask.review");
    if (current.state === "waiting_for_input" && current.ask && !asking) return t("identity.platformTask.answered");
    return t(`identity.platformTask.${current.state}`);
  }

  const Identity = agent?.Identity, Mark = agent?.Mark;
  const title = t("identity.platformTask.title");
  return <main className="sign-in"><div className="sign-in-card consent consent-grants">
    <header><WorkspaceMark size={20}/>{title}</header>
    <div><h1>{task && Identity ? <Identity>{who => who ? <>
      {Mark && <span aria-hidden="true"><Mark size={36} state={faces[task.state]}/> </span>}
      {translateParts("identity.platformTask.namedTitle", { name: <UserText key="name">{who.name}</UserText> })}
    </> : title}</Identity> : title}</h1>
      {task && <><h2>{t("identity.platformTask.mention")}</h2><p><UserText>{task.mention}</UserText></p>
        <dl className="consent-organization">{(["platform", "installation", "conversation"] as const).map(key =>
          <div key={key}><dt>{t(`identity.platformTask.${key}`)}</dt><dd><UserText>{key === "platform" ? platformName(t, task.platform) : task[key]}</UserText></dd></div>)}</dl></>}
    </div>
    <div className="sign-in-ways">
      {task ? <><p role="status">{status(task)}</p>
        {task.state === "waiting_for_input" && task.question && <div className="consent-notice"><p><UserText>{task.question}</UserText></p>
          {task.input && <><h2>{t("identity.platformTask.input")}</h2><pre className="platform-task-input" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><UserText>{task.input}</UserText></pre></>}</div>}
        {task.answer !== undefined && <section aria-label={t("identity.platformTask.answer")}><h2>{t("identity.platformTask.answer")}</h2>
          <p><UserText>{task.answer}</UserText></p>
          {task.post && !posted && <p role="note">{t("identity.platformTask.private")}</p>}
          {posted && !ended && <p role="status">{t("identity.platformTask.posted")}</p>}</section>}
        {!ended && <div className="consent-actions">
          <button type="button" className="secondary" disabled={busy || task.state === "cancelling"} onClick={() => void act("cancel")}>{t(task.post && !posted ? "identity.platformTask.keep" : "identity.platformTask.cancel")}</button>
          {task.post && !posted && <button type="button" className="primary" disabled={busy} onClick={() => void act("post")}>{t("identity.platformTask.post")}</button>}
          {asking && <>
            <button type="button" className="secondary" disabled={busy} onClick={() => void act("decline")}>{t("identity.platformTask.decline")}</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void act("allow")}>{t("identity.platformTask.allow")}</button>
          </>}
        </div>}</> : !error && <p role="status">{t("identity.platformTask.loading")}</p>}
      {error && <p role="alert">{t(`identity.platformTask.${error}`)}</p>}
    </div>
  </div></main>;
}

export default function PlatformTaskPage({ route }: AppPageProps) {
  const who = useSession();
  const app = appById("agent");
  const segment = /^\/platform-task\/([^/]+)$/.exec(route)?.[1] ?? "";
  let id: string;
  try { id = decodeURIComponent(segment); } catch { id = ""; }
  return <Task key={`${sessionScope(who) ?? ""}:${route}`} id={who === undefined ? undefined : id}
    agent={app && who?.principal && !turnedOff(app, who.servicesOff) ? app : undefined}/>;
}
