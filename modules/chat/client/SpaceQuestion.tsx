import { useState, type FormEvent } from "react";
import { chatRoute } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { KnowledgeAnswer } from "@open-workspace/core/knowledge";
import type { AgentFace } from "@open-workspace/core/agent-face";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";
import { Avatar } from "./Message";

export function SpaceQuestion({ conversation, agent, includeMessages, files, close }: {
  conversation: string; agent: { id: string; name: string; face?: AgentFace }; includeMessages: boolean; files: WorkspaceFile[]; close(): void;
}) {
  const t = useT();
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<KnowledgeAnswer>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function ask(event: FormEvent) {
    event.preventDefault();
    if (busy || !question.trim()) return;
    setBusy(true); setError(""); setAnswer(undefined);
    try { setAnswer(await chatApi.askInSpace(conversation, agent.id, question.trim())); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <Dialog title={<><span aria-hidden><Avatar person={agent} size={32} state={busy ? "thinking" : error ? "blocked" : answer ? "done" : "idle"}/></span> {t(includeMessages ? "chat.spaceQuestion.withMessages" : "chat.spaceQuestion", { name: agent.name })}</>} onClose={close}>
    <form onSubmit={ask}>
      <label className="ch-label">{t("chat.spaceQuestion.prompt")}<input value={question} required maxLength={4096} disabled={busy} autoFocus
        onChange={event => { setQuestion(event.target.value); setAnswer(undefined); setError(""); }}/></label>
      <p>{t(includeMessages ? "chat.spaceQuestion.messagesPrivate" : "chat.spaceQuestion.private")}</p>
      {busy && <p role="status">{t("chat.loading")}</p>}
      {error && <p role="alert">{error}</p>}
      {answer && <div aria-live="polite"><p>{answer.found ? answer.answer : t(includeMessages ? "chat.spaceQuestion.messagesEmpty" : "chat.spaceQuestion.empty")}</p>
        {answer.sources.length > 0 && <ul>{answer.sources.map(source => <li key={source.id}>
          {source.anchor.kind === "message"
            ? <a href={`#${chatRoute({ conversation: source.anchor.conversation, thread: source.anchor.thread, message: source.resource.id })}`}>{t("chat.spaceQuestion.message")}</a>
            : <a href={`#/file/${encodeURIComponent(source.resource.id)}`}>{files.find(file => file.id === source.resource.id)?.name ?? t("chat.spaceQuestion.source")}</a>}
          <blockquote>{source.text}</blockquote>
        </li>)}</ul>}
      </div>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={close}>{t("chat.close")}</button>
        <button className="text-button" disabled={busy || !question.trim()}>{t("chat.spaceQuestion.ask")}</button></div>
    </form>
  </Dialog>;
}
