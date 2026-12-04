import type { ChatPerson, ConversationView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, Clock3, Plus, X } from "@open-workspace/client-core/ui/icons";
import { STANDUP_DEFAULTS, SURVEY_QUESTION_MAX, type SpaceStandupConfigView, type SpaceStandupRoundView } from "@open-workspace/core/space-async";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";

/*
 * Daily stand-up on working days in a Chat space (CA7; requirements-agent-host, AGH-262; HAT-98):
 * - `StandupSection`: embedded in "About this agent" (SpaceAgentDialog) so managers configure schedule, cut-off,
 *   reminder lead, G4 business calendar, and stand-up questions.
 * - `StandupDialog`: opened from a space's More options menu so any member can submit their daily check-in, see
 *   the active round and recent compiled digests, and managers can configure or run/compile stand-ups.
 */

export function StandupSection({ conversation, manages, onSaved }: { conversation: ConversationView; manages: boolean; onSaved?(): void }) {
  const t = useT();
  const [config, setConfig] = useState<SpaceStandupConfigView>();
  const [enabled, setEnabled] = useState(false);
  const [time, setTime] = useState<string>(STANDUP_DEFAULTS.time);
  const [remindAfter, setRemindAfter] = useState<number>(STANDUP_DEFAULTS.remindAfterMinutes);
  const [cutoff, setCutoff] = useState<number>(STANDUP_DEFAULTS.cutoffMinutes);
  const [businessCalendar, setBusinessCalendar] = useState("");
  const [questions, setQuestions] = useState<string[]>([...STANDUP_DEFAULTS.questions]);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    void chatApi.getStandup(conversation.id).then((found) => {
      setConfig(found.standup);
      if (found.standup) {
        setEnabled(found.standup.enabled);
        setTime(found.standup.time);
        setRemindAfter(found.standup.remindAfterMinutes);
        setCutoff(found.standup.cutoffMinutes);
        setBusinessCalendar(found.standup.businessCalendar ?? "");
        setQuestions(found.standup.questions);
      }
    }, (failure) => setError(errorText(failure)));
  }, [conversation.id]);

  useEffect(load, [load]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    setSaved(false);
    setBusy(true);
    try {
      const cleaned = questions.map((q) => q.trim()).filter(Boolean);
      const result = await chatApi.setStandup(conversation.id, {
        enabled, time, cutoffMinutes: cutoff, remindAfterMinutes: Math.min(remindAfter, Math.max(1, cutoff - 1)),
        questions: cleaned.length ? cleaned : [...STANDUP_DEFAULTS.questions],
        businessCalendar: businessCalendar.trim(),
      });
      setConfig(result.standup);
      setSaved(true);
      onSaved?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="ch-agent-standup" aria-label={t("chat.standup.title")}>
    <h3>{t("chat.standup.title")}</h3>
    <p className="ch-note">{t("chat.standup.means")}</p>
    {manages ? <form className="ch-async-form" onSubmit={(event) => void save(event)}>
      <label className="ch-check">
        <input type="checkbox" role="switch" checked={enabled} disabled={busy} onChange={(event) => setEnabled(event.target.checked)}/>
        <span><strong>{t("chat.standup.enabled")}</strong></span>
      </label>
      <div className="ch-standup-time-grid">
        <label className="ch-label">
          {t("chat.standup.timeField")}
          <input type="time" value={time} disabled={busy} onChange={(event) => setTime(event.target.value)}/>
        </label>
        <label className="ch-label">
          {t("chat.standup.remindField")}
          <input type="number" min={1} max={479} value={remindAfter} disabled={busy} onChange={(event) => setRemindAfter(Number(event.target.value))}/>
        </label>
        <label className="ch-label">
          {t("chat.standup.cutoffField")}
          <input type="number" min={5} max={480} value={cutoff} disabled={busy} onChange={(event) => setCutoff(Number(event.target.value))}/>
        </label>
      </div>
      <label className="ch-label">
        {t("chat.standup.calendarField")}
        <input value={businessCalendar} maxLength={128} disabled={busy} placeholder={t("chat.standup.calendarPlaceholder")}
          onChange={(event) => setBusinessCalendar(event.target.value)}/>
      </label>
      <fieldset className="ch-async-fieldset">
        <legend>{t("chat.standup.questionsField")}</legend>
        {questions.map((q, idx) => <div key={idx} className="ch-async-option-row">
          <input aria-label={t("chat.standup.questionLabel", { number: idx + 1 })} value={q} maxLength={300} disabled={busy}
            onChange={(event) => setQuestions(questions.map((each, at) => at === idx ? event.target.value : each))}/>
          {questions.length > 1 && <button type="button" className="ch-icon-button" disabled={busy}
            aria-label={t("chat.survey.removeQuestion", { number: idx + 1 })}
            onClick={() => setQuestions(questions.filter((_each, at) => at !== idx))}><X size={16}/></button>}
        </div>)}
        {questions.length < SURVEY_QUESTION_MAX && <button type="button" className="text-button" disabled={busy}
          onClick={() => setQuestions([...questions, ""])}><Plus size={14}/> {t("chat.survey.addQuestion")}</button>}
      </fieldset>
      {saved && <p className="ch-note" role="status">{t("chat.standup.saved")}</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="ch-async-actions">
        <button type="submit" className="text-button" disabled={busy}>{t("chat.standup.save")}</button>
      </div>
    </form> : <p className="ch-note">
      {config?.enabled ? t("chat.standup.scheduledAt", { time: config.time }) : t("chat.standup.off")}
    </p>}
  </section>;
}

export function StandupDialog({ conversation, me, people, onClose, onChanged }: {
  conversation: ConversationView; me: string; people: Map<string, ChatPerson>; onClose(): void; onChanged(): void;
}) {
  const t = useT();
  const manages = conversation.role === "manager";
  const isGuest = Boolean(people.get(me)?.external || (!conversation.may.appointAgent.allowed && conversation.may.appointAgent.why === "guest"));
  const [standup, setStandup] = useState<SpaceStandupConfigView>();
  const [active, setActive] = useState<SpaceStandupRoundView>();
  const [recent, setRecent] = useState<SpaceStandupRoundView[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [blockers, setBlockers] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    void chatApi.getStandup(conversation.id).then((found) => {
      setStandup(found.standup);
      setActive(found.activeRound);
      setRecent(found.recentRounds);
      if (found.activeRound?.myPrompt?.answers) {
        const prefilled: Record<string, string> = {};
        for (const item of found.activeRound.myPrompt.answers) prefilled[item.question] = item.answer;
        setAnswers(prefilled);
        setBlockers(found.activeRound.myPrompt.blockers ?? "");
      }
    }, (failure) => setError(errorText(failure)));
  }, [conversation.id]);

  useEffect(load, [load]);

  async function submitCheckIn(event: FormEvent) {
    event.preventDefault();
    if (!active) return;
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const list = active.questions.map((question) => ({ question, answer: (answers[question] ?? "").trim() })).filter((item) => item.answer);
      const result = await chatApi.submitStandup(conversation.id, {
        round: active.id, answers: list, ...(blockers.trim() ? { blockers: blockers.trim() } : {}),
      });
      setActive(result.round);
      setStatus(t("chat.standup.submitted"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const result = await chatApi.runStandup(conversation.id);
      if (result.skipped) {
        setStatus(result.reason === "non_working_day" ? t("chat.standup.skippedHoliday") : t("chat.standup.alreadyStarted"));
      } else {
        setStatus(t("chat.standup.startedNow"));
      }
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function compileNow() {
    if (!active) return;
    setError("");
    setStatus("");
    setBusy(true);
    try {
      await chatApi.compileStandup(conversation.id, active.id);
      setStatus(t("chat.standup.compiledNow"));
      onChanged();
      load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("chat.standup.title")} onClose={onClose} wide className="ch-standup-dialog">
    {active && <section className="ch-standup-active" aria-label={t("chat.standup.activeRound", { date: active.date })}>
      <header className="ch-async-head">
        <Clock3 size={18} aria-hidden/>
        <div className="ch-async-title">
          <strong>{t("chat.standup.activeRound", { date: active.date })}</strong>
          <small>{t("chat.standup.progress", { responded: active.responded.length, expected: active.expected.length })}</small>
        </div>
        {active.myPrompt?.submittedAt && <span className="ch-chip"><Check size={14} aria-hidden/> {t("chat.standup.checkedIn")}</span>}
      </header>
      {!isGuest && <form className="ch-async-form" onSubmit={(event) => void submitCheckIn(event)}>
        {active.questions.map((question) => <label key={question} className="ch-label">
          {question}
          <textarea rows={2} maxLength={2000} disabled={busy} value={answers[question] ?? ""}
            placeholder={t("chat.standup.answerPlaceholder")}
            onChange={(event) => setAnswers({ ...answers, [question]: event.target.value })}/>
        </label>)}
        <label className="ch-label">
          {t("chat.standup.blockersField")}
          <input value={blockers} maxLength={1000} disabled={busy} placeholder={t("chat.standup.blockersPlaceholder")}
            onChange={(event) => setBlockers(event.target.value)}/>
        </label>
        <div className="ch-async-actions">
          <button type="submit" className="primary-button" disabled={busy}>
            {active.myPrompt?.submittedAt ? t("chat.standup.updateAnswer") : t("chat.standup.submitAnswer")}
          </button>
          {manages && <button type="button" className="text-button" disabled={busy} onClick={() => void compileNow()}>
            {t("chat.standup.compileNow")}
          </button>}
        </div>
      </form>}
      {active.missing.length > 0 && <p className="ch-note">
        {t("chat.standup.waitingOn", { names: active.missing.map((id) => people.get(id)?.name ?? id).join(", ") })}
      </p>}
    </section>}

    {!active && standup && manages && <div className="ch-async-actions">
      <button type="button" className="primary-button" disabled={busy} onClick={() => void runNow()}>{t("chat.standup.runNow")}</button>
    </div>}

    {manages && <StandupSection conversation={conversation} manages={manages} onSaved={load}/>}

    {recent.filter((r) => r.state === "compiled").length > 0 && <section className="ch-standup-recent">
      <h3>{t("chat.standup.recent")}</h3>
      <ul>
        {recent.filter((r) => r.state === "compiled").slice(0, 3).map((round) => <li key={round.id}>
          <strong>{round.date}</strong>
          <small>{t("chat.standup.progress", { responded: round.responded.length, expected: round.expected.length })}</small>
        </li>)}
      </ul>
    </section>}

    {status && <p className="ch-note" role="status">{status}</p>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("chat.close")}</button>
    </div>
  </Dialog>;
}
