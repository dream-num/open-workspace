import { useEffect, useState } from "react";
import { homeApp, type AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { platformTaskCapabilities as ops, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";

function Task({ id }: { id: string }) {
  const t = useT();
  const [task, setTask] = useState<PlatformTaskView>();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ended = task?.state === "done" || task?.state === "failed" || task?.state === "cancelled";

  useEffect(() => {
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

  useEffect(() => { setAnswer(""); }, [task?.question]);

  async function act(action: "answer" | "cancel") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await callCapability<PlatformTaskView>(ops[action].id, action === "answer" ? { id, answer } : { id });
      setTask(next);
      setAnswer("");
    } catch (cause) {
      if (cause instanceof CapabilityRefusal && cause.code === "not_found") { setTask(undefined); setError("missing"); }
      else setError(cause instanceof CapabilityRefusal && cause.code === "not_configured" ? "answerUnavailable" : "actionFailed");
    } finally { setBusy(false); }
  }

  return <main className="sign-in"><div className="sign-in-card consent consent-grants">
    <header><ProductIcon kind={homeApp().id} size={20}/>{t("workspace.signIn")}</header>
    <div><h1>{t("identity.platformTask.title")}</h1>
      {task && <><h2>{t("identity.platformTask.mention")}</h2><p><UserText>{task.mention}</UserText></p>
        <dl className="consent-organization">{(["platform", "installation", "conversation"] as const).map(key =>
          <div key={key}><dt>{t(`identity.platformTask.${key}`)}</dt><dd><UserText>{task[key]}</UserText></dd></div>)}</dl></>}
    </div>
    <div className="sign-in-ways">
      {task ? <><p role="status">{t(`identity.platformTask.${task.state}`)}</p>
        {task.state === "waiting_for_input" && <label className="sign-in-field">
          <span><UserText>{task.question}</UserText></span>
          <input value={answer} disabled={busy} autoComplete="off" onChange={event => setAnswer(event.target.value)}/>
        </label>}
        {!ended && <div className="consent-actions">
          <button type="button" className="secondary" disabled={busy || task.state === "cancelling"} onClick={() => void act("cancel")}>{t("identity.platformTask.cancel")}</button>
          {task.state === "waiting_for_input" && <button type="button" className="primary" disabled={busy || !answer.trim()} onClick={() => void act("answer")}>{t("identity.platformTask.answer")}</button>}
        </div>}</> : !error && <p role="status">{t("identity.platformTask.loading")}</p>}
      {error && <p role="alert">{t(`identity.platformTask.${error}`)}</p>}
    </div>
  </div></main>;
}

export default function PlatformTaskPage({ route }: AppPageProps) {
  const segment = /^\/platform-task\/([^/]+)$/.exec(route)?.[1] ?? "";
  let id: string;
  try { id = decodeURIComponent(segment); } catch { id = ""; }
  return <Task key={route} id={id}/>;
}
