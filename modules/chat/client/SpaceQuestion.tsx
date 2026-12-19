import { useState, type FormEvent } from "react";
import { PassageLinks } from "@open-workspace/client-core/knowledge";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { KnowledgeAnswer, KnowledgePassage } from "@open-workspace/core/knowledge";
import type { AgentFace } from "@open-workspace/core/agent-face";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";
import { Avatar } from "./Message";

export function SpaceQuestion({ conversation, agent, includeMessages, files, close }: {
  conversation: string; agent: { id: string; name: string; face?: AgentFace }; includeMessages: boolean; files: WorkspaceFile[]; close(): void;
}) {
  const t = useT();
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<KnowledgeAnswer>();
  const [sources, setSources] = useState<KnowledgePassage[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function ask(event: FormEvent) {
    event.preventDefault();
    if (busy || !question.trim()) return;
    setBusy(true); setError(""); setAnswer(undefined);
    try {
      const response = await chatApi.askInSpace(conversation, agent.id, question.trim(), sources?.length ? sources.map(({ id, revision }) => ({ id, revision })) : undefined);
      setAnswer(response); setSources(undefined);
    } catch (failure) { setSources(undefined); setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  async function findSources() {
    setBusy(true); setError(""); setAnswer(undefined); setSources(undefined);
    try { setSources((await chatApi.sharedSources(conversation, agent.id, question.trim())).passages); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  const name = (source: KnowledgePassage) => source.anchor.kind === "message" ? t("chat.spaceQuestion.message")
    : files.find(file => file.id === source.resource.id)?.name ?? t("chat.spaceQuestion.source");
  return <Dialog title={<><span aria-hidden><Avatar person={{ ...agent, kind: "app", organizationAgent: true, owner: { kind: "organization" } }} size={32} state={busy ? "thinking" : error ? "blocked" : answer ? "done" : "idle"}/></span> {t(includeMessages ? "chat.spaceQuestion.withMessages" : "chat.spaceQuestion", { name: agent.name })}</>} onClose={close}>
    <form onSubmit={ask}>
      <label className="ch-label">{t("chat.spaceQuestion.prompt")}<input value={question} required maxLength={4096} disabled={busy} autoFocus
        onChange={event => { setQuestion(event.target.value); setSources(undefined); setAnswer(undefined); setError(""); }}/></label>
      <p>{t(includeMessages ? "chat.spaceQuestion.messagesPrivate" : "chat.spaceQuestion.private")}</p>
      {busy && <LoadingBar label={t("chat.loading")}/>}
      {error && <p role="alert">{error}</p>}
      {answer && <div aria-live="polite"><p>{answer.found ? answer.answer : t(includeMessages ? "chat.spaceQuestion.messagesEmpty" : "chat.spaceQuestion.empty")}</p>
        {answer.sources.length > 0 && <PassageLinks passages={answer.sources} name={name}/>}
      </div>}
      {sources && (sources.length ? <PassageLinks passages={sources} name={name}/> : <p role="status">{t("workspace.search.empty")}</p>)}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={close}>{t("chat.close")}</button>
        <button type="button" className="text-button" disabled={busy || !question.trim()} onClick={() => void findSources()}>{t("workspace.search.shared")}</button>
        <button className="text-button" disabled={busy || !question.trim()}>{t("chat.spaceQuestion.ask")}</button></div>
    </form>
  </Dialog>;
}
