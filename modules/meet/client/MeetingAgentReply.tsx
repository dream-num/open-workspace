import { useLayoutEffect, useRef, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { requestPage } from "@open-workspace/core/request";

export interface MeetingRun { id: string; session: string }
interface Reply extends MeetingRun {
  state: "running" | "waiting" | "done" | "failed" | "cancelled";
  answer: string;
  error?: string;
  ask?: { id: string };
}

const agentEvent = (name: string) => `copilot.${name}`;
const removed = agentEvent("session.removed");
const ended = agentEvent("run.ended");

function Answer({ task, forget }: { task: MeetingRun; forget(): void }) {
  const t = useT();
  const [answer, setAnswer] = useState<Reply>();
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    let revision = 0;
    let timer: number | undefined;
    function read() {
      const current = ++revision;
      window.clearTimeout(timer);
      if (document.hidden) { setAnswer(undefined); return; }
      void callCapability<{ run: Reply }>("copilot.run.read", { id: task.id }).then(({ run }) => {
        if (current !== revision) return;
        if (run.id !== task.id || run.session !== task.session) { forget(); return; }
        setAnswer(run);
        setFailed(false);
        const active = run.state === "running" || run.state === "waiting";
        timer = window.setTimeout(read, active ? 1500 : 30_000);
      }, (error: unknown) => {
        if (current !== revision) return;
        setAnswer(undefined);
        if (error instanceof CapabilityRefusal && ["not_found", "forbidden", "unauthenticated", "not_enabled"].includes(error.code)) forget();
        else setFailed(true);
      });
    }
    function recheck() { setAnswer(undefined); setFailed(false); read(); }
    refresh.current = recheck;
    read();
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      ++revision;
      window.clearTimeout(timer);
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [task, forget]);
  useLiveEvents([ended, agentEvent("agent.conversation.changed"), agentEvent("policy.changed"), "authorization.access.changed"], event => {
    if (event.type !== ended || event.subject === task.session) refresh.current();
  }, () => refresh.current());
  return <section className="mc-agent-answer" aria-label={t("meet.agent.answer")}>
    {answer?.answer && <p>{answer.answer}</p>}
    {failed && <button type="button" className="mc-agent-disclosure" onClick={() => refresh.current()}>{t("workspace.tryAgain")}</button>}
    {!failed && (!answer || answer.state === "running") && <span role="status">{t("meet.agent.working")}</span>}
    {answer?.state === "waiting" && <span role="status">{t("meet.agent.needsReview")}</span>}
    {answer?.ask && <a href={requestPage(answer.ask.id)} target="_blank" rel="noopener noreferrer">{t("meet.agent.review")}</a>}
    {answer?.state === "failed" && <span role="alert">{answer.error || t("meet.agent.runFailed")}</span>}
    {answer?.state === "cancelled" && <span role="status">{t("meet.agent.cancelled")}</span>}
    {answer?.state === "done" && !answer.answer && <span role="status">{t("meet.agent.finished")}</span>}
  </section>;
}

export function MeetingAgentReply({ task, forget }: { task: MeetingRun; forget(): void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useLiveEvents([removed], event => { if (event.subject === task.session) forget(); });
  return <>
    <button type="button" className="mc-agent-disclosure" aria-expanded={open}
      onClick={() => setOpen(!open)}>{t(open ? "meet.agent.hideAnswer" : "meet.agent.showAnswer")}</button>
    {open && <Answer task={task} forget={forget}/>}
    <a href="#/chat/agent" target="_blank" rel="noopener noreferrer">{t("meet.agent.privateReply")}</a>
  </>;
}
