import { displayDateFormatter } from "@open-workspace/client-core/model";
import { useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Lock } from "@open-workspace/client-core/ui/icons";
import type { CallSourceCitation } from "@open-workspace/core/call-agent";
import type { MeetAssistantMode, MeetAssistantReply } from "@open-workspace/core/call-management";
import { AgentMark, type HostingAgent } from "./AgentTile";

/*
 * In-call AI assistance & "Ask about the meeting in progress" side panel (BP27; S9).
 *
 * - Quick assistance actions: Summarize so far, Action items, Open questions, and Catch me up.
 * - "Ask about this meeting" form wired to the in-call assistant capability (and delegating public Q&A to the
 *   MA6 hosting agent when one is appointed, preserving AX2 audience safety and Sources citations).
 */

const QUICK_MODES: readonly MeetAssistantMode[] = ["summary", "actions", "questions", "catchup"];

export function AssistantPanel({ call, agent }: { call: string; agent?: HostingAgent }) {
  const t = useT();
  const locale = useLocale();
  const [question, setQuestion] = useState("");
  const [privateMode, setPrivateMode] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [replies, setReplies] = useState<MeetAssistantReply[]>([]);

  const hasHostingAgent = Boolean(agent?.delegation && agent.participant && agent.state !== "held");
  const time = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });

  const runAssist = async (mode: MeetAssistantMode, text?: string, isPrivate?: boolean) => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const { reply } = await callCapability<{ reply: MeetAssistantReply }>("meet.assistant.ask", {
        call,
        mode,
        ...(text ? { question: text } : {}),
        private: isPrivate ?? (mode !== "ask" ? true : privateMode),
      });
      setReplies((prev) => [reply, ...prev]);
      if (mode === "ask") setQuestion("");
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = question.trim();
    if (!trimmed) return;
    void runAssist("ask", trimmed, privateMode);
  };

  const renderCitation = (citation: CallSourceCitation) => (
    <li key={citation.id} className="ms-citation" data-testid="assistant-citation">
      <div className="ms-citation-head">
        <span className="ms-kind">{t(`meet.sources.kind.${citation.kind}`)}</span>
        {citation.href ? (
          <a className="ms-link" href={citation.href} target="_blank" rel="noopener noreferrer">{citation.title}</a>
        ) : (
          <strong className="ms-title">{citation.title}</strong>
        )}
        {citation.at !== undefined && <time>{time(citation.at)}</time>}
      </div>
      {citation.excerpt && <blockquote className="ms-excerpt" dir="auto">{citation.excerpt}</blockquote>}
    </li>
  );

  return (
    <div className="ma-panel" data-testid="assistant-panel">
      <p className="ms-intro">{t("meet.assistant.intro")}</p>

      <div className="ma-quick" role="group" aria-label={t("meet.assistant.quickActions")}>
        {QUICK_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            className="ma-chip"
            data-testid={`assistant-mode-${mode}`}
            disabled={busy}
            onClick={() => void runAssist(mode, undefined, true)}
          >
            {t(`meet.assistant.mode.${mode}`)}
          </button>
        ))}
      </div>

      <form className="ms-ask" onSubmit={submit} data-testid="assistant-ask-form">
        <div className="ms-scope" role="radiogroup" aria-label={t("meet.sources.scopeLabel")}>
          <button
            type="button"
            role="radio"
            aria-checked={privateMode}
            className={privateMode ? "active" : ""}
            onClick={() => setPrivateMode(true)}
          >
            <Lock size={14}/>{t("meet.sources.scopePrivate")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={!privateMode}
            className={!privateMode ? "active" : ""}
            disabled={!hasHostingAgent}
            title={hasHostingAgent ? undefined : t("meet.assistant.publicNeedsAgent")}
            onClick={() => setPrivateMode(false)}
          >
            {t("meet.sources.scopePublic")}
          </button>
        </div>
        <div className="ms-ask-row">
          <input
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={t("meet.assistant.askPlaceholder")}
            aria-label={t("meet.assistant.askPlaceholder")}
            disabled={busy}
            maxLength={4000}
          />
          <button type="submit" disabled={busy || !question.trim()}>
            {busy ? t("meet.sources.asking") : t("meet.sources.askSend")}
          </button>
        </div>
      </form>

      {problem && <p className="mp-problem" role="alert">{problem}</p>}

      {replies.length > 0 ? (
        <div className="ms-list" data-testid="assistant-replies">
          {replies.map((entry) => (
            <article
              key={entry.id}
              className={`ms-card ${entry.visibility === "private" ? "ms-card-private" : ""}`}
              data-testid="assistant-reply"
              data-mode={entry.mode}
              data-visibility={entry.visibility}
            >
              <header className="ms-card-head">
                <span className="ms-agent-name">
                  <strong>{t(`meet.assistant.mode.${entry.mode}`)}</strong>
                  <AgentMark/>
                </span>
                <span className="ms-meta">
                  {entry.visibility === "private" ? t("meet.sources.scopePrivate") : t("meet.sources.scopePublic")} · <time>{time(entry.at)}</time>
                </span>
              </header>
              {entry.question && <p className="ms-question" dir="auto">{entry.question}</p>}
              <p className="ms-answer" dir="auto">{entry.answer}</p>
              {entry.citations.length > 0 && (
                <ol className="ms-citations">{entry.citations.map(renderCitation)}</ol>
              )}
            </article>
          ))}
        </div>
      ) : (
        <p className="ms-empty">{t("meet.assistant.empty")}</p>
      )}
    </div>
  );
}
