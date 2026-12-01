import { useEffect, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { requestPage } from "@open-workspace/core/request";
import { todosApi, type Todo } from "./todos";

const faces = { queued: "thinking", working: "working", in_review: "waiting", accepted: "done", failed: "blocked" } as const;

export function TodoDraftReview({ todo, onChange, onError }: { todo: Todo; onChange: (todo: Todo) => void; onError: (error: unknown) => void }) {
  const t = useT();
  const [agent, setAgent] = useState<{ name: string; state: string }>();
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const work = todo.agentWork;
  const loadAgent = () => { void callCapability<{ name: string; state: string }>("copilot.agent.get").then(setAgent, () => setAgent(undefined)); };
  useEffect(loadAgent, []);
  useLiveEvents(["copilot.agent.*"], loadAgent, loadAgent);
  useLiveEvents(["todos.item.changed"], event => {
    if (event.subject === todo.id) void todosApi.get(todo.id).then(onChange, onError);
  });
  // A stopped worker or a pending approval can change progress before the task handler emits another event.
  useEffect(() => {
    if (work?.state !== "working" && work?.state !== "queued") return;
    let active = true;
    let timer: number;
    function refresh() {
      timer = window.setTimeout(() => {
        void todosApi.get(todo.id).then(found => { if (active) onChange(found); }, () => {}).finally(() => { if (active) refresh(); });
      }, 3000);
    }
    refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [todo.id, work?.state, onChange]);
  const Mark = appById("agent")?.Mark;
  const face = { size: 28, state: work ? faces[work.state] : "idle" as const };
  async function decide(operation: () => Promise<Todo>) {
    setBusy(true);
    try { onChange(await operation()); setInstruction(""); } catch (error) { onError(error); } finally { setBusy(false); }
  }
  if (!agent && !work) return null;
  return <section className="cal-todo-steps">
    {agent && <h3>{Mark && <Mark {...face}/>} {agent.name}</h3>}
    {work && <p role="status">{t(`calendar.tasks.draft.${work.state}`)}</p>}
    {work?.file && <p><a href={`#/file/${encodeURIComponent(work.file)}`}>{t("calendar.tasks.draft.open")}</a></p>}
    {work?.acceptedLink && work.file && work.acceptedDigest && appById("flows") && <p>
      <a href={`#/flows/report/${encodeURIComponent(work.file)}/${work.acceptedDigest}`}>{t("calendar.tasks.draft.propose")}</a></p>}
    {work?.acceptedLink && <label className="cal-fields">{t("calendar.tasks.draft.acceptedLink")}<input type="url" readOnly
      value={new URL(work.acceptedLink, window.location.origin).href} onFocus={event => event.currentTarget.select()}/></label>}
    {work?.error && <p role="alert">{work.error}</p>}
    {work?.request && <p><a href={requestPage(work.request)}>{t("calendar.tasks.draft.approval")}</a></p>}
    {todo.state === "open" && agent?.state === "active" && (todo.canDelegate || work?.state === "in_review") && <>
      <label className="cal-fields">{t(work?.state === "in_review" ? "calendar.tasks.draft.feedback" : "calendar.tasks.draft.instruction")}
        <textarea rows={2} maxLength={8192} value={instruction} onChange={event => setInstruction(event.target.value)}/>
      </label>
      <div className="cal-dialog-actions">
        {todo.canDelegate && <button type="button" className="cal-text-button" disabled={busy}
          onClick={() => void decide(() => todosApi.delegate(todo.id, todo.version, instruction.trim()))}>{t("calendar.tasks.draft.delegate", { name: agent.name })}</button>}
        {work?.state === "in_review" && <>
          <button type="button" className="cal-text-button" disabled={busy || !instruction.trim() || !work.file}
            onClick={() => void decide(() => todosApi.review(todo.id, todo.version, "revise", instruction.trim()))}>{t("calendar.tasks.draft.revise")}</button>
          <button type="button" className="cal-tonal" disabled={busy || !work.file}
            onClick={() => void decide(() => todosApi.review(todo.id, todo.version, "accept"))}>{t("calendar.tasks.draft.accept")}</button>
        </>}
      </div>
    </>}
  </section>;
}
