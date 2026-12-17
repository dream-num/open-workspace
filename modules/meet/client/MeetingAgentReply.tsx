import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { requestPage } from "@open-workspace/core/request";

export interface MeetingRun { id: string; session: string; generation: number }
interface Reply extends Pick<MeetingRun, "id" | "session"> {
  state: "running" | "waiting" | "done" | "failed" | "cancelled";
  answer: string;
  flowDraft?: string;
  error?: string;
  ask?: { id: string };
}

const agentEvent = (name: string) => `copilot.${name}`;
const removed = agentEvent("session.removed");
const ended = agentEvent("run.ended");
const conversationChanged = agentEvent("agent.conversation.changed");
const denied = (error: unknown) => error instanceof CapabilityRefusal && ["not_found", "forbidden", "unauthenticated", "not_enabled"].includes(error.code);

function Answer({ task, forget, ownerDocument }: { task: MeetingRun; forget(): void; ownerDocument: Document }) {
  const t = useT();
  const [answer, setAnswer] = useState<Reply>();
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const view = ownerDocument.defaultView;
    if (!view) return;
    let revision = 0;
    let timer: number | undefined;
    function read() {
      const current = ++revision;
      window.clearTimeout(timer);
      if (ownerDocument.hidden) { setAnswer(undefined); return; }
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
        if (denied(error)) forget();
        else setFailed(true);
      });
    }
    function recheck() { setAnswer(undefined); setFailed(false); read(); }
    refresh.current = recheck;
    read();
    view.addEventListener("focus", recheck);
    ownerDocument.addEventListener("visibilitychange", recheck);
    return () => {
      ++revision;
      window.clearTimeout(timer);
      view.removeEventListener("focus", recheck);
      ownerDocument.removeEventListener("visibilitychange", recheck);
    };
  }, [task, forget, ownerDocument]);
  useLiveEvents([ended, agentEvent("policy.changed"), "authorization.access.changed"], event => {
    if (event.type !== ended || event.subject === task.session) refresh.current();
  }, () => refresh.current());
  return <section className="mc-agent-answer" aria-label={t("meet.agent.answer")}>
    {answer?.answer && <p>{answer.answer}</p>}
    {answer?.flowDraft && <a href={`#/flows/f/${encodeURIComponent(answer.flowDraft)}`} target="_blank" rel="noopener noreferrer">{t("meet.agent.previewFlow")}</a>}
    {failed && <button type="button" className="mc-agent-disclosure" onClick={() => refresh.current()}>{t("workspace.tryAgain")}</button>}
    {!failed && (!answer || answer.state === "running") && <span role="status">{t("meet.agent.working")}</span>}
    {answer?.state === "waiting" && <span role="status">{t("meet.agent.needsReview")}</span>}
    {answer?.ask && <a href={requestPage(answer.ask.id)} target="_blank" rel="noopener noreferrer">{t("meet.agent.review")}</a>}
    {answer?.state === "failed" && <span role="alert">{answer.error || t("meet.agent.runFailed")}</span>}
    {answer?.state === "cancelled" && <span role="status">{t("meet.agent.cancelled")}</span>}
    {answer?.state === "done" && !answer.answer && <span role="status">{t("meet.agent.finished")}</span>}
  </section>;
}

export function MeetingAgentReply({ task, forget, ownerDocument }: { task: MeetingRun; forget(): void; ownerDocument: Document }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [access, setAccess] = useState<"ready" | "checking" | "failed">("ready");
  const revision = useRef(0);
  const verify = useCallback(() => {
    const current = ++revision.current;
    setAccess("checking");
    // Deleting a private thread advances its generation but leaves its session ID unchanged.
    void callCapability<{ session: string; generation?: number }>("copilot.agent.conversation.get", { includeNotices: false }).then(view => {
      if (current !== revision.current) return;
      if (view.session !== task.session || (view.generation ?? 0) !== task.generation) forget();
      else setAccess("ready");
    }, (error: unknown) => {
      if (current !== revision.current) return;
      if (denied(error)) forget();
      else setAccess("failed");
    });
  }, [task, forget]);
  useLayoutEffect(() => () => { ++revision.current; }, []);
  useLiveEvents([removed, conversationChanged], event => {
    if (event.type !== removed || event.subject === task.session) verify();
  }, verify);
  return <>
    <button type="button" className="mc-agent-disclosure" aria-expanded={open}
      onClick={() => setOpen(!open)}>{t(open ? "meet.agent.hideAnswer" : "meet.agent.showAnswer")}</button>
    {open && access === "ready" && <Answer ownerDocument={ownerDocument} task={task} forget={forget}/>}
    {open && access === "failed" && <button type="button" className="mc-agent-disclosure" onClick={verify}>{t("workspace.tryAgain")}</button>}
    {(open || ownerDocument === document) && <a href="#/chat/agent" target="_blank" rel="noopener noreferrer">{t("meet.agent.privateReply")}</a>}
  </>;
}
