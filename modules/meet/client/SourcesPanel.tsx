import { displayDateFormatter } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { Lock } from "@open-workspace/client-core/ui/icons";
import type { CallAnswerView, CallOpenQuestion, CallSourceCitation } from "@open-workspace/core/call-agent";
import type { EventEnvelope } from "@open-workspace/core/event";
import { AgentMark, type HostingAgent } from "./AgentTile";
import { MEET_EVENTS } from "./common";

/*
 * Sources side panel for a live call (MA6; requirements-agent-host, AGH-150 to AGH-154, AGH-010, AGH-011;
 * docs/ui/meet.md, "Sources panel").
 *
 * - Lists every public cited answer from the hosting agent (both spoken and in-call message answers) with clickable
 *   source links that open under each reader's own access, excerpts and timestamps.
 * - Shows open questions noted for the meeting's minutes and lets participants note unanswered questions.
 * - Lets participants ask the hosting agent publicly or in private (`private: true`); private answers appear ONLY to
 *   the requester in a separate "Only you" section, never spoken and never in public Sources or minutes.
 */

interface SourcesResponse {
  answers: CallAnswerView[];
  privateAnswers?: CallAnswerView[];
  openQuestions: CallOpenQuestion[];
}

export function SourcesPanel({ call, agent, tick }: { call: string; agent?: HostingAgent; tick: number }) {
  const t = useT();
  const locale = useLocale();
  const [answers, setAnswers] = useState<CallAnswerView[]>([]);
  const [privateAnswers, setPrivateAnswers] = useState<CallAnswerView[]>([]);
  const [openQuestions, setOpenQuestions] = useState<CallOpenQuestion[]>([]);
  const [question, setQuestion] = useState("");
  const [privateMode, setPrivateMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [noting, setNoting] = useState<string>();
  const [problem, setProblem] = useState<string>();

  const load = useCallback(() => {
    void callCapability<SourcesResponse>("meet.sources.list", { call, includePrivate: true }).then((result) => {
      setAnswers(result.answers);
      setPrivateAnswers(result.privateAnswers ?? []);
      setOpenQuestions(result.openQuestions);
    }, () => undefined);
  }, [call]);

  useEffect(load, [load, tick]);
  useLiveEvents(
    [MEET_EVENTS.answerPosted, MEET_EVENTS.openQuestionNoted],
    useCallback((event: EventEnvelope) => { if (event.subject === call) load(); }, [call, load]),
    load,
  );

  const time = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  const hasAgent = Boolean(agent?.delegation && agent.participant);
  const held = agent?.state === "held";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await callCapability<{ answer: CallAnswerView }>("meet.agent.ask", {
        call,
        question: text,
        ...(privateMode ? { private: true } : { replyIn: "message" }),
      });
      setQuestion("");
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const noteQuestion = async (entry: CallAnswerView) => {
    if (noting) return;
    setNoting(entry.id);
    setProblem(undefined);
    try {
      await callCapability<{ openQuestion: CallOpenQuestion }>("meet.openquestion.add", {
        call,
        question: entry.question,
        answerId: entry.id,
      });
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setNoting(undefined);
    }
  };

  const renderCitation = (citation: CallSourceCitation) => (
    <li key={citation.id} className="ms-citation" data-testid="source-citation" data-kind={citation.kind} data-restricted={citation.restricted ? "true" : "false"}>
      <div className="ms-citation-head">
        <span className="ms-kind">{t(`meet.sources.kind.${citation.kind}`)}</span>
        {citation.restricted ? (
          <span className="ms-restricted"><Lock size={14}/>{t("meet.sources.restricted")}</span>
        ) : citation.href ? (
          <a className="ms-link" href={citation.href} target="_blank" rel="noopener noreferrer">{citation.title}</a>
        ) : (
          <strong className="ms-title">{citation.title}</strong>
        )}
        {citation.at !== undefined && !citation.restricted && <time>{time(citation.at)}</time>}
      </div>
      {!citation.restricted && citation.excerpt && <blockquote className="ms-excerpt" dir="auto">{citation.excerpt}</blockquote>}
    </li>
  );

  const renderCard = (entry: CallAnswerView) => (
    <article key={entry.id} className={`ms-card ${entry.visibility === "private" ? "ms-card-private" : ""}`} data-testid="source-answer" data-status={entry.status} data-visibility={entry.visibility}>
      <header className="ms-card-head">
        <span className="ms-agent-name">
          <strong>{entry.agent.name}</strong>
          <AgentMark/>
        </span>
        <span className="ms-meta">
          {t(`meet.sources.channel.${entry.channel}`)} · <time>{time(entry.at)}</time>
        </span>
      </header>
      <p className="ms-question" dir="auto"><span>{entry.askedBy.name}:</span> {entry.question}</p>
      <p className="ms-answer" dir="auto">{entry.answer}</p>
      {entry.status !== "answered" && (
        <span className={`ms-status ms-status-${entry.status}`}>{t(`meet.sources.status.${entry.status}`)}</span>
      )}
      {entry.citations.length > 0 && (
        <ol className="ms-citations">{entry.citations.map(renderCitation)}</ol>
      )}
      {entry.visibility === "public" && entry.status === "unknown" && entry.offeredOpenQuestion && (
        <div className="ms-open-action">
          {entry.openQuestionId ? (
            <span className="ms-noted">{t("meet.sources.notedBadge")}</span>
          ) : (
            <button type="button" className="ms-note-btn" disabled={noting === entry.id} onClick={() => void noteQuestion(entry)}>
              {t("meet.sources.noteForMinutes")}
            </button>
          )}
        </div>
      )}
    </article>
  );

  return (
    <div className="ms" data-testid="sources-panel">
      <p className="ms-intro">{t("meet.sources.intro")}</p>

      {hasAgent ? (
        <form className="ms-ask" onSubmit={submit} data-testid="sources-ask-form">
          <div className="ms-scope" role="radiogroup" aria-label={t("meet.sources.scopeLabel")}>
            <button type="button" role="radio" aria-checked={!privateMode} className={!privateMode ? "active" : ""} onClick={() => setPrivateMode(false)}>
              {t("meet.sources.scopePublic")}
            </button>
            <button type="button" role="radio" aria-checked={privateMode} className={privateMode ? "active" : ""} onClick={() => setPrivateMode(true)}>
              <Lock size={14}/>{t("meet.sources.scopePrivate")}
            </button>
          </div>
          {privateMode && (
            <p className="ms-private-note">
              {t("meet.sources.privateNote")}{" "}
              <a href="#/chat/agent" target="_blank" rel="noopener noreferrer">{t("meet.sources.ownAgent")}</a>
            </p>
          )}
          <div className="ms-ask-row">
            <input
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder={t(privateMode ? "meet.sources.askPrivatePlaceholder" : "meet.sources.askPlaceholder")}
              aria-label={t(privateMode ? "meet.sources.askPrivatePlaceholder" : "meet.sources.askPlaceholder")}
              disabled={busy || held}
              maxLength={4000}
            />
            <button type="submit" disabled={busy || held || !question.trim()}>
              {busy ? t("meet.sources.asking") : t("meet.sources.askSend")}
            </button>
          </div>
          {held && <p className="ms-hint">{t("meet.sources.agentHeld")}</p>}
        </form>
      ) : (
        <p className="ms-hint">{t("meet.sources.noAgent")}</p>
      )}

      {problem && <p className="mp-problem" role="alert">{problem}</p>}

      {privateAnswers.length > 0 && (
        <section className="ms-section ms-private-section" aria-label={t("meet.sources.privateHeading")} data-testid="sources-private">
          <h3><Lock size={14}/>{t("meet.sources.privateHeading")}</h3>
          <div className="ms-list">{privateAnswers.map(renderCard)}</div>
        </section>
      )}

      <section className="ms-section" aria-label={t("meet.sources.publicHeading")} data-testid="sources-public">
        <h3>{t("meet.sources.publicHeading")}</h3>
        {answers.length > 0 ? (
          <div className="ms-list">{answers.map(renderCard)}</div>
        ) : (
          <p className="ms-empty">{t("meet.sources.empty")}</p>
        )}
      </section>

      {openQuestions.length > 0 && (
        <section className="ms-section" aria-label={t("meet.sources.openQuestionsHeading")} data-testid="sources-open-questions">
          <h3>{t("meet.sources.openQuestionsHeading")}</h3>
          <ul className="ms-open-list">
            {openQuestions.map((entry) => (
              <li key={entry.id} data-testid="open-question-item">
                <p dir="auto">{entry.question}</p>
                <small>{entry.askedBy.name} · <time>{time(entry.at)}</time></small>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
