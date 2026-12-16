import type { ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, ListChecks, Lock, Plus, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { POLL_OPTION_MAX, POLL_OPTION_MIN, SURVEY_QUESTION_MAX, type ChatSurveyView } from "@open-workspace/core/space-async";
import { useEffect, useState, type FormEvent } from "react";
import { CreationPanel } from "./Dialogs";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";

/*
 * Short surveys with true anonymity in Chat (CA7; requirements-agent-host, AGH-261; HAT-97):
 * - `CreateSurveyDialog`: lets a member create a 1-10 question survey (choice or written text), anonymous by default.
 * - `SurveyCard`: displays the survey card in the timeline, opens the private `AnswerSurveyDialog`, shows response
 *   count, lets the creator/manager close & compile, and renders compiled counts and anonymous written answers.
 */

interface DraftQuestion {
  prompt: string;
  kind: "choice" | "text";
  options: string[];
  multiple: boolean;
}

const blankQuestion = (kind: "choice" | "text" = "choice"): DraftQuestion => ({
  prompt: "", kind, options: ["", ""], multiple: false,
});

export function CreateSurveyDialog({ conversation, thread, onClose, onCreated }: {
  conversation: ConversationView; thread?: string; onClose(): void; onCreated(survey: ChatSurveyView): void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [anonymous, setAnonymous] = useState(true);
  const [questions, setQuestions] = useState<DraftQuestion[]>([blankQuestion("choice"), blankQuestion("text")]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function updateQuestion(index: number, patch: Partial<DraftQuestion>) {
    setQuestions((current) => current.map((q, at) => at === index ? { ...q, ...patch } : q));
  }

  const valid = Boolean(title.trim()) && questions.length >= 1 && questions.every((q) => {
    if (!q.prompt.trim()) return false;
    if (q.kind === "choice") return q.options.map((o) => o.trim()).filter(Boolean).length >= POLL_OPTION_MIN;
    return true;
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await chatApi.createSurvey(conversation.id, {
        ...(thread ? { thread } : {}),
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        anonymous,
        questions: questions.map((q, idx) => ({
          id: `q${idx + 1}`,
          prompt: q.prompt.trim(),
          kind: q.kind,
          ...(q.kind === "choice" ? { options: q.options.map((o) => o.trim()).filter(Boolean), multiple: q.multiple } : {}),
          required: true,
        })),
      });
      onCreated(result.survey);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <CreationPanel title={t("chat.survey.createTitle")} onClose={onClose}>
    <form className="ch-async-form" onSubmit={(event) => void submit(event)}>
      <label className="ch-label">
        {t("chat.survey.titleField")}
        <input value={title} maxLength={200} required disabled={busy} placeholder={t("chat.survey.titlePlaceholder")}
          onChange={(event) => setTitle(event.target.value)}/>
      </label>
      <label className="ch-label">
        {t("chat.survey.descriptionField")}
        <input value={description} maxLength={1000} disabled={busy} placeholder={t("chat.survey.descriptionPlaceholder")}
          onChange={(event) => setDescription(event.target.value)}/>
      </label>
      <label className="ch-check">
        <input type="checkbox" checked={anonymous} disabled={busy} onChange={(event) => setAnonymous(event.target.checked)}/>
        <span><strong>{t("chat.survey.anonymous")}</strong><small>{t("chat.survey.anonymousMeans")}</small></span>
      </label>
      <div className="ch-survey-questions-editor">
        {questions.map((question, idx) => <fieldset key={idx} className="ch-async-fieldset ch-survey-q-box">
          <legend className="ch-survey-q-legend">
            <span>{t("chat.survey.questionNumber", { number: idx + 1 })}</span>
            {questions.length > 1 && <button type="button" className="ch-icon-button" disabled={busy}
              aria-label={t("chat.survey.removeQuestion", { number: idx + 1 })}
              onClick={() => setQuestions(questions.filter((_q, at) => at !== idx))}><X size={16}/></button>}
          </legend>
          <div className="ch-survey-q-row">
            <input aria-label={t("chat.survey.questionPrompt", { number: idx + 1 })} value={question.prompt} maxLength={500} disabled={busy}
              placeholder={t("chat.survey.questionPlaceholder")}
              onChange={(event) => updateQuestion(idx, { prompt: event.target.value })}/>
            <SelectControl aria-label={t("chat.survey.questionKind", { number: idx + 1 })} value={question.kind} disabled={busy}
              onChange={(event) => updateQuestion(idx, { kind: event.target.value as "choice" | "text" })}>
              <option value="choice">{t("chat.survey.kind.choice")}</option>
              <option value="text">{t("chat.survey.kind.text")}</option>
            </SelectControl>
          </div>
          {question.kind === "choice" && <div className="ch-survey-q-options">
            {question.options.map((opt, optIdx) => <div key={optIdx} className="ch-async-option-row">
              <input aria-label={t("chat.survey.choiceLabel", { question: idx + 1, option: optIdx + 1 })} value={opt} maxLength={200} disabled={busy}
                placeholder={t("chat.poll.optionPlaceholder", { number: optIdx + 1 })}
                onChange={(event) => updateQuestion(idx, { options: question.options.map((each, at) => at === optIdx ? event.target.value : each) })}/>
              {question.options.length > POLL_OPTION_MIN && <button type="button" className="ch-icon-button" disabled={busy}
                aria-label={t("chat.poll.removeOption", { number: optIdx + 1 })}
                onClick={() => updateQuestion(idx, { options: question.options.filter((_each, at) => at !== optIdx) })}><X size={16}/></button>}
            </div>)}
            <div className="ch-survey-q-controls">
              {question.options.length < POLL_OPTION_MAX && <button type="button" className="text-button" disabled={busy}
                onClick={() => updateQuestion(idx, { options: [...question.options, ""] })}><Plus size={16}/> {t("chat.poll.addOption")}</button>}
              <label className="ch-check">
                <input type="checkbox" checked={question.multiple} disabled={busy}
                  onChange={(event) => updateQuestion(idx, { multiple: event.target.checked })}/>
                <span>{t("chat.poll.multiple")}</span>
              </label>
            </div>
          </div>}
        </fieldset>)}
        {questions.length < SURVEY_QUESTION_MAX && <button type="button" className="text-button" disabled={busy}
          onClick={() => setQuestions([...questions, blankQuestion("text")])}><Plus size={16}/> {t("chat.survey.addQuestion")}</button>}
      </div>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("chat.cancel")}</button>
        <button type="submit" className="primary-button" disabled={busy || !valid}>
          {busy ? t("chat.survey.creating") : t("chat.survey.createSubmit")}
        </button>
      </div>
    </form>
  </CreationPanel>;
}

function AnswerSurveyDialog({ survey, conversationId, onClose, onAnswered }: {
  survey: ChatSurveyView; conversationId: string; onClose(): void; onAnswered(updated: ChatSurveyView): void;
}) {
  const t = useT();
  const [choices, setChoices] = useState<Record<string, number[]>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function toggleChoice(questionId: string, index: number, multiple: boolean) {
    setChoices((current) => {
      const prev = current[questionId] ?? [];
      if (!multiple) return { ...current, [questionId]: [index] };
      return { ...current, [questionId]: prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort((a, b) => a - b) };
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const answers = survey.questions.map((q) => q.kind === "choice"
        ? { questionId: q.id, choiceIndices: choices[q.id] ?? [] }
        : { questionId: q.id, text: (texts[q.id] ?? "").trim() });
      const result = await chatApi.answerSurvey(conversationId, survey.id, answers);
      onAnswered(result.survey);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={survey.title} onClose={onClose} wide className="ch-survey-answer-dialog">
    <form className="ch-async-form" onSubmit={(event) => void submit(event)}>
      {survey.anonymous && <p className="ch-note ch-anon-notice" role="note"><Lock size={14} aria-hidden/> {t("chat.survey.anonymousNotice")}</p>}
      {survey.description && <p className="ch-note">{survey.description}</p>}
      {survey.questions.map((question) => <fieldset key={question.id} className="ch-async-fieldset">
        <legend>{question.prompt}</legend>
        {question.kind === "choice" ? (question.options ?? []).map((opt, idx) => <label key={idx} className="ch-check">
          <input type={question.multiple ? "checkbox" : "radio"} name={`srv-${survey.id}-${question.id}`}
            checked={(choices[question.id] ?? []).includes(idx)} disabled={busy}
            onChange={() => toggleChoice(question.id, idx, Boolean(question.multiple))}/>
          <span>{opt}</span>
        </label>) : <textarea aria-label={question.prompt} rows={2} maxLength={2000} disabled={busy}
          value={texts[question.id] ?? ""} placeholder={t("chat.survey.textPlaceholder")}
          onChange={(event) => setTexts({ ...texts, [question.id]: event.target.value })}/>}
      </fieldset>)}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("chat.cancel")}</button>
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? t("chat.survey.submitting") : t("chat.survey.submitAnswer")}
        </button>
      </div>
    </form>
  </Dialog>;
}

export function SurveyCard({ survey: initial, conversation, me }: {
  survey: ChatSurveyView; conversation: ConversationView; me: string;
}) {
  const t = useT();
  const [survey, setSurvey] = useState(initial);
  const [answering, setAnswering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setSurvey(initial); }, [initial]);

  const open = survey.state === "open";
  const canManage = survey.createdBy === me || conversation.role === "manager";

  async function closeNow() {
    setError("");
    setBusy(true);
    try {
      const updated = await chatApi.closeSurvey(conversation.id, survey.id);
      setSurvey(updated.survey);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="ch-card ch-async-card ch-survey-card" data-survey={survey.id} data-state={survey.state}
    aria-label={t("chat.survey.cardLabel", { title: survey.title })}>
    <header className="ch-async-head">
      <ListChecks size={18} aria-hidden/>
      <div className="ch-async-title">
        <strong>{survey.title}</strong>
        <small>
          {t("chat.survey.questionCount", { count: survey.questions.length })}
          {survey.anonymous && <> · <Lock size={14} aria-hidden/> {t("chat.survey.anonymousBadge")}</>}
        </small>
      </div>
      <span className="ch-chip" role="status">{t(`chat.poll.state.${survey.state}`)}</span>
    </header>
    {survey.description && <p className="ch-note">{survey.description}</p>}
    {survey.state === "closed" && survey.compiled && <div className="ch-survey-results">
      {survey.overview && <p className="ch-survey-overview">{survey.overview}</p>}
      {survey.compiled.map((item) => <div key={item.questionId} className="ch-survey-result-q">
        <strong>{item.prompt}</strong>
        {item.kind === "choice" && item.choices && <ul className="ch-poll-options">
          {item.choices.map((choice) => {
            const pct = item.responseCount > 0 ? Math.round((choice.count / item.responseCount) * 100) : 0;
            return <li key={choice.index} className="ch-poll-option">
              <div className="ch-poll-bar" style={{ width: `${Math.min(100, pct)}%` }} aria-hidden/>
              <div className="ch-poll-option-row">
                <span className="ch-poll-option-text">{choice.text}</span>
                <span className="ch-poll-count">{t("chat.poll.voteCount", { count: choice.count, pct })}</span>
              </div>
            </li>;
          })}
        </ul>}
        {item.kind === "text" && <div className="ch-survey-text-results">
          {item.summary && <p className="ch-note">{item.summary}</p>}
          {item.textAnswers && item.textAnswers.length > 0
            ? <ul>{item.textAnswers.map((answer, idx) => <li key={idx}>{answer}</li>)}</ul>
            : <p className="ch-note">{t("chat.survey.noTextAnswers")}</p>}
        </div>}
      </div>)}
    </div>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    <footer className="ch-async-foot">
      <span>{t("chat.survey.responseCount", { count: survey.responseCount })}</span>
      <div className="ch-async-actions">
        {open && (survey.hasAnswered
          ? <span className="ch-chip"><Check size={14} aria-hidden/> {t("chat.survey.answered")}</span>
          : <button type="button" className="primary-button" disabled={busy} onClick={() => setAnswering(true)}>{t("chat.survey.answerPrivately")}</button>)}
        {open && canManage && <button type="button" className="text-button" disabled={busy} onClick={() => void closeNow()}>{t("chat.survey.closeAndCompile")}</button>}
      </div>
    </footer>
    {answering && <AnswerSurveyDialog survey={survey} conversationId={conversation.id} onClose={() => setAnswering(false)} onAnswered={setSurvey}/>}
  </section>;
}
