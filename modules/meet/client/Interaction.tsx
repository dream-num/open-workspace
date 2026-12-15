import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import {
  ArrowUp, Bell, ChartColumn, Check, CircleHelp, Clock3, Eye, EyeOff, LayoutGrid, ListChecks, Plus, Send, Smile,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { CallSnapshot } from "@open-workspace/core/call";
import type { CallLiveMessage } from "@open-workspace/core/call-agent";
import {
  INTERACTION_LIMITS, REACTION_EMOJIS,
  type BreakoutSessionView, type CallReaction, type PollView, type QuestionSort, type QuestionView, type ReactionEmoji, type ReactionSummary,
} from "@open-workspace/core/call-interaction";

/*
 * In-call interaction UI (MA7; AGH-160 to AGH-165; docs/ui/meet.md):
 * - Reactions button, floating 9-emoji picker strip and rising stage overlay (stays off business bus).
 * - Activities panel with four tabs: Polls, Q&A, Breakout rooms and Quick quizzes.
 * - Breakout status banner above the stage (30-second countdown, latest host broadcast, help alerts).
 */

const REACTION_TTL_MS = 4500;

export interface CallReactionsState {
  enabled: boolean;
  recent: CallReaction[];
  pickerOpen: boolean;
  setPickerOpen(open: boolean): void;
  send(emoji: ReactionEmoji): Promise<void>;
  setEnabled(enabled: boolean): Promise<void>;
  live(messages: CallLiveMessage[]): void;
}

export function useCallReactions(
  call: string | undefined,
  onProblem?: (message: string | undefined) => void,
): CallReactionsState {
  const [enabled, setEnabledState] = useState(true);
  const [recent, setRecent] = useState<CallReaction[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const seenIds = useRef(new Set<string>());

  const pushReaction = useCallback((reaction: CallReaction) => {
    if (seenIds.current.has(reaction.id)) return;
    seenIds.current.add(reaction.id);
    if (seenIds.current.size > 200) {
      const first = seenIds.current.values().next().value;
      if (first) seenIds.current.delete(first);
    }
    setRecent((prev) => [...prev.slice(-11), reaction]);
    window.setTimeout(() => {
      setRecent((prev) => prev.filter((item) => item.id !== reaction.id));
    }, REACTION_TTL_MS);
  }, []);

  const sync = useCallback(() => {
    if (!call) return;
    void callCapability<ReactionSummary>("meet.reaction.summary", { call, windowSeconds: 15 })
      .then((summary) => {
        setEnabledState(summary.enabled);
        if (!summary.enabled) setPickerOpen(false);
        for (const item of summary.recent ?? []) {
          if (Date.now() - item.at <= REACTION_TTL_MS + 2000) pushReaction(item);
        }
      }, () => undefined);
  }, [call, pushReaction]);

  useEffect(() => {
    seenIds.current.clear();
    setRecent([]);
    setPickerOpen(false);
    if (!call) return;
    sync();
    const timer = window.setInterval(() => { if (!document.hidden) sync(); }, 2500);
    return () => window.clearInterval(timer);
  }, [call, sync]);

  const live = useCallback((messages: CallLiveMessage[]) => {
    for (const msg of messages) {
      if (msg.type === "reaction") pushReaction(msg.reaction);
      else if (msg.type === "reactions.state") {
        setEnabledState(msg.enabled);
        if (!msg.enabled) setPickerOpen(false);
      }
    }
  }, [pushReaction]);

  const send = useCallback(async (emoji: ReactionEmoji) => {
    if (!call) return;
    onProblem?.(undefined);
    try {
      const res = await callCapability<{ reaction: CallReaction }>("meet.reaction.send", { call, emoji });
      pushReaction(res.reaction);
    } catch (error) {
      onProblem?.(errorText(error));
      sync();
    }
  }, [call, onProblem, pushReaction, sync]);

  const setEnabled = useCallback(async (next: boolean) => {
    if (!call) return;
    onProblem?.(undefined);
    try {
      const res = await callCapability<{ enabled: boolean }>("meet.reaction.set", { call, enabled: next });
      setEnabledState(res.enabled);
      if (!res.enabled) setPickerOpen(false);
    } catch (error) {
      onProblem?.(errorText(error));
    }
  }, [call, onProblem]);

  return { enabled, recent, pickerOpen, setPickerOpen, send, setEnabled, live };
}

/** Floating overlay showing recent emoji reactions rising above the bottom-left of the stage. */
export function ReactionsOverlay({ reactions }: { reactions: readonly CallReaction[] }) {
  const t = useT();
  if (!reactions.length) return null;
  return <div className="mc-reactions-stage" aria-label={t("meet.interaction.reactionsRegion")} aria-live="polite" data-testid="reactions-overlay">
    {reactions.map((item) => <span key={item.id} className="mc-reaction-bubble" data-testid="reaction-bubble">
      <span className="mc-reaction-emoji" aria-hidden="true">{item.emoji}</span>
      {item.senderName && <span className="mc-reaction-sender">{item.senderName}</span>}
    </span>)}
  </div>;
}

/** Control bar button + floating 9-emoji reaction strip (docs/ui/meet.md, Reactions). */
export function ReactionsButton({ reactions }: { reactions: CallReactionsState }) {
  const t = useT();
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reactions.pickerOpen) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !wrap.current?.contains(event.target as Node)) {
        reactions.setPickerOpen(false);
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, [reactions]);

  const label = reactions.enabled ? t("meet.interaction.sendReaction") : t("meet.interaction.reactionsOff");
  return <div className="mc-reaction-wrap" ref={wrap}>
    <button
      type="button"
      className={`mc-button ${reactions.pickerOpen ? "on" : ""}`}
      aria-label={label}
      aria-expanded={reactions.pickerOpen}
      disabled={!reactions.enabled}
      title={label}
      data-testid="reactions-button"
      onClick={() => reactions.setPickerOpen(!reactions.pickerOpen)}
    >
      <Smile size={24} filled={reactions.pickerOpen}/>
    </button>
    {reactions.pickerOpen && reactions.enabled && <div className="mc-reaction-strip" role="toolbar" aria-label={t("meet.interaction.sendReaction")} data-testid="reactions-strip">
      {REACTION_EMOJIS.map((emoji) => <button
        key={emoji}
        type="button"
        className="mc-reaction-pick"
        aria-label={t("meet.interaction.reactWith", { emoji })}
        data-testid={`reaction-pick-${emoji}`}
        onClick={() => void reactions.send(emoji)}
      >
        {emoji}
      </button>)}
    </div>}
  </div>;
}

/** Breakout room hook shared between the stage banner and Activities panel. */
export function useCallBreakout(call: string | undefined) {
  const [breakout, setBreakout] = useState<BreakoutSessionView>();
  const refresh = useCallback(() => {
    if (!call) return;
    void callCapability<{ breakout: BreakoutSessionView }>("meet.breakout.get", { call })
      .then((res) => setBreakout(res.breakout), () => undefined);
  }, [call]);
  useEffect(() => {
    setBreakout(undefined);
    if (!call) return;
    refresh();
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 3000);
    return () => window.clearInterval(timer);
  }, [call, refresh]);
  useLiveEvents(["meet.breakout.*"], refresh, refresh);
  return { breakout, refresh };
}

/** Live breakout room banner above the stage: timer/countdown, latest host broadcast and help alerts. */
export function BreakoutBanner({ call, breakout, host, onOpenActivities, onChanged }: {
  call: string;
  breakout?: BreakoutSessionView;
  host: boolean;
  onOpenActivities(): void;
  onChanged(): void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  if (!breakout || (breakout.state !== "open" && breakout.state !== "closing")) return null;
  const myRoom = breakout.myRoom ? breakout.rooms.find((r) => r.id === breakout.myRoom) : undefined;
  const latestBroadcast = breakout.broadcasts.at(-1);
  const helpRooms = breakout.rooms.filter((r) => Boolean(r.help));

  const askHelp = async () => {
    if (!myRoom) return;
    setBusy(true);
    try {
      await callCapability("meet.breakout.help", { call, room: myRoom.id });
      onChanged();
    } finally { setBusy(false); }
  };

  return <div className={`mc-breakout-banner ${breakout.inCountdown ? "countdown" : ""}`} role="status" data-testid="breakout-banner">
    <div className="mc-breakout-banner-main">
      <Clock3 size={18}/>
      <span>
        {breakout.inCountdown && breakout.remainingSeconds !== undefined
          ? t("meet.interaction.breakoutCountdown", { seconds: breakout.remainingSeconds })
          : myRoom
            ? t("meet.interaction.breakoutInRoom", { name: myRoom.name })
            : t("meet.interaction.breakoutOpenCount", { count: breakout.rooms.length })}
      </span>
      {!breakout.inCountdown && breakout.remainingSeconds !== undefined && (
        <span className="mc-breakout-time">{t("meet.interaction.breakoutRemaining", { seconds: breakout.remainingSeconds })}</span>
      )}
    </div>
    {latestBroadcast && <div className="mc-breakout-broadcast" data-testid="breakout-broadcast-banner">
      <strong>{t("meet.interaction.broadcastLabel")}:</strong> {latestBroadcast.text}
    </div>}
    {host && helpRooms.length > 0 && <div className="mc-breakout-help-alert" data-testid="breakout-help-alert">
      <Bell size={16}/>
      <span>{t("meet.interaction.breakoutHelpAlert", { room: helpRooms[0].name, name: helpRooms[0].help!.by.name })}</span>
    </div>}
    <div className="mc-breakout-banner-actions">
      {!host && myRoom && <button type="button" className="mc-breakout-btn" disabled={busy} onClick={() => void askHelp()}>{t("meet.interaction.breakoutAskHelp")}</button>}
      <button type="button" className="mc-breakout-btn" onClick={onOpenActivities}>{t("meet.interaction.breakoutManage")}</button>
    </div>
  </div>;
}

type ActivityTab = "polls" | "qa" | "breakout" | "quizzes";

export function ActivitiesPanel({ call, host, snapshot, breakout, onBreakoutChanged }: {
  call: string;
  host: boolean;
  snapshot: CallSnapshot;
  breakout?: BreakoutSessionView;
  onBreakoutChanged(): void;
}) {
  const t = useT();
  const [tab, setTab] = useState<ActivityTab>("polls");

  return <div className="ma" data-testid="activities-panel">
    <div className="ma-tabs" role="tablist" aria-label={t("meet.panel.activities")}>
      <button type="button" role="tab" aria-selected={tab === "polls"} className={tab === "polls" ? "active" : ""} data-testid="tab-polls" onClick={() => setTab("polls")}>
        <ChartColumn size={16}/><span>{t("meet.interaction.tab.polls")}</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === "qa"} className={tab === "qa" ? "active" : ""} data-testid="tab-qa" onClick={() => setTab("qa")}>
        <CircleHelp size={16}/><span>{t("meet.interaction.tab.qa")}</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === "breakout"} className={tab === "breakout" ? "active" : ""} data-testid="tab-breakout" onClick={() => setTab("breakout")}>
        <LayoutGrid size={16}/><span>{t("meet.interaction.tab.breakout")}</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === "quizzes"} className={tab === "quizzes" ? "active" : ""} data-testid="tab-quizzes" onClick={() => setTab("quizzes")}>
        <ListChecks size={16}/><span>{t("meet.interaction.tab.quizzes")}</span>
      </button>
    </div>
    {tab === "polls" && <PollsTab call={call} host={host} kind="poll"/>}
    {tab === "qa" && <QaTab call={call} host={host}/>}
    {tab === "breakout" && <BreakoutTab call={call} host={host} snapshot={snapshot} breakout={breakout} onChanged={onBreakoutChanged}/>}
    {tab === "quizzes" && <PollsTab call={call} host={host} kind="quiz"/>}
  </div>;
}

/* ---- Polls & Quick Quizzes Tab ---- */

function PollsTab({ call, host, kind }: { call: string; host: boolean; kind: "poll" | "quiz" }) {
  const t = useT();
  const [polls, setPolls] = useState<PollView[]>([]);
  const [problem, setProblem] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [multipleChoice, setMultipleChoice] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [correctIndices, setCorrectIndices] = useState<number[]>([0]);
  const [explanation, setExplanation] = useState("");
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void callCapability<{ polls: PollView[] }>("meet.poll.get", { call, kind })
      .then((res) => setPolls(res.polls), (err) => setProblem(errorText(err)));
  }, [call, kind]);
  useEffect(load, [load]);
  useLiveEvents(["meet.poll.*"], load, load);

  const submitCreate = async (event: FormEvent) => {
    event.preventDefault();
    setProblem(undefined);
    const cleaned = options.map((o) => o.trim()).filter(Boolean);
    if (!question.trim() || cleaned.length < 2) {
      setProblem(t("meet.interaction.pollValidation"));
      return;
    }
    setBusy(true);
    try {
      await callCapability("meet.poll.create", {
        call,
        kind,
        question: question.trim(),
        options: cleaned,
        multipleChoice,
        anonymous,
        ...(kind === "quiz" ? { correctOptions: correctIndices.filter((i) => i < cleaned.length) } : {}),
        ...(kind === "quiz" && explanation.trim() ? { explanation: explanation.trim() } : {}),
      });
      setQuestion("");
      setOptions(["", ""]);
      setMultipleChoice(false);
      setAnonymous(false);
      setCorrectIndices([0]);
      setExplanation("");
      setCreating(false);
      load();
    } catch (error) {
      setProblem(errorText(error));
    } finally { setBusy(false); }
  };

  const toggleSelect = (poll: PollView, optId: string) => {
    setSelections((prev) => {
      const cur = prev[poll.id] ?? [];
      if (!poll.multipleChoice) return { ...prev, [poll.id]: [optId] };
      return { ...prev, [poll.id]: cur.includes(optId) ? cur.filter((x) => x !== optId) : [...cur, optId] };
    });
  };

  const vote = async (poll: PollView) => {
    const chosen = selections[poll.id] ?? [];
    if (!chosen.length) return;
    setProblem(undefined);
    setBusy(true);
    try {
      await callCapability("meet.poll.vote", { call, poll: poll.id, options: chosen });
      load();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };

  const closePoll = async (pollId: string) => {
    setProblem(undefined);
    setBusy(true);
    try {
      await callCapability("meet.poll.close", { call, poll: pollId, showResults: true });
      load();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };

  const toggleCorrect = (index: number) => {
    if (!multipleChoice) { setCorrectIndices([index]); return; }
    setCorrectIndices((prev) => prev.includes(index) ? prev.filter((x) => x !== index) : [...prev, index]);
  };

  const isQuiz = kind === "quiz";
  return <div className="ma-section">
    {problem && <p className="ma-error" role="alert">{problem}</p>}
    {host && !creating && <button type="button" className="ma-primary" data-testid={isQuiz ? "new-quiz-btn" : "new-poll-btn"} onClick={() => setCreating(true)}>
      <Plus size={18}/>{t(isQuiz ? "meet.interaction.quizStart" : "meet.interaction.pollStart")}
    </button>}
    {host && creating && <form className="ma-form" onSubmit={submitCreate} data-testid={isQuiz ? "quiz-form" : "poll-form"}>
      <input
        className="ma-input"
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        placeholder={t(isQuiz ? "meet.interaction.quizQuestionPlaceholder" : "meet.interaction.pollQuestionPlaceholder")}
        aria-label={t("meet.interaction.questionLabel")}
        maxLength={INTERACTION_LIMITS.maxPollQuestionLength}
      />
      <div className="ma-options-edit">
        {options.map((opt, idx) => <div key={idx} className="ma-option-row">
          {isQuiz && <input
            type={multipleChoice ? "checkbox" : "radio"}
            name="quiz-correct"
            checked={correctIndices.includes(idx)}
            onChange={() => toggleCorrect(idx)}
            aria-label={t("meet.interaction.quizMarkCorrect", { number: idx + 1 })}
            title={t("meet.interaction.quizMarkCorrect", { number: idx + 1 })}
          />}
          <input
            className="ma-input"
            value={opt}
            onChange={(e) => setOptions((prev) => prev.map((v, i) => i === idx ? e.target.value : v))}
            placeholder={t("meet.interaction.optionPlaceholder", { number: idx + 1 })}
            aria-label={t("meet.interaction.optionPlaceholder", { number: idx + 1 })}
            maxLength={INTERACTION_LIMITS.maxPollOptionLength}
          />
        </div>)}
        {options.length < INTERACTION_LIMITS.maxPollOptions && <button type="button" className="ma-text-btn" onClick={() => setOptions((prev) => [...prev, ""])}>
          <Plus size={16}/>{t("meet.interaction.addOption")}
        </button>}
      </div>
      {isQuiz && <input
        className="ma-input"
        value={explanation}
        onChange={(e) => setExplanation(e.target.value)}
        placeholder={t("meet.interaction.quizExplanationPlaceholder")}
        aria-label={t("meet.interaction.quizExplanationPlaceholder")}
        maxLength={INTERACTION_LIMITS.maxQuizExplanationLength}
      />}
      <label className="ma-check"><input type="checkbox" checked={multipleChoice} onChange={(e) => { setMultipleChoice(e.target.checked); if (!e.target.checked) setCorrectIndices((prev) => [prev[0] ?? 0]); }}/>{t("meet.interaction.multipleChoice")}</label>
      <label className="ma-check"><input type="checkbox" checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)}/>{t("meet.interaction.anonymous")}</label>
      <div className="ma-form-actions">
        <button type="button" className="ma-text-btn" onClick={() => setCreating(false)}>{t("meet.hosting.cancel")}</button>
        <button type="submit" className="ma-primary" disabled={busy}>{t(isQuiz ? "meet.interaction.quizLaunch" : "meet.interaction.pollLaunch")}</button>
      </div>
    </form>}
    {!polls.length && !creating && <p className="ma-empty">{t(isQuiz ? "meet.interaction.quizEmpty" : "meet.interaction.pollEmpty")}</p>}
    <div className="ma-list">
      {[...polls].reverse().map((poll) => {
        const chosen = selections[poll.id] ?? [];
        return <article key={poll.id} className="ma-card" data-testid={`${kind}-card`}>
          <div className="ma-card-head">
            <h3>{poll.question}</h3>
            <span className={`ma-pill ${poll.state}`}>{t(poll.state === "open" ? "meet.interaction.stateLive" : "meet.interaction.stateClosed")}</span>
          </div>
          <div className="ma-meta">
            <span>{t("meet.interaction.voteCount", { count: poll.totalVotes })}</span>
            {poll.anonymous && <span>· {t("meet.interaction.anonymousBadge")}</span>}
            {poll.hasVoted && <span>· {t("meet.interaction.votedBadge")}</span>}
          </div>
          <ul className="ma-options">
            {poll.options.map((opt) => {
              const pct = poll.totalVotes > 0 && opt.votes !== undefined ? Math.round((opt.votes / poll.totalVotes) * 100) : 0;
              const selected = chosen.includes(opt.id);
              return <li key={opt.id} className={`ma-opt ${opt.correct ? "correct" : ""}`}>
                {poll.state === "open" && !poll.hasVoted ? (
                  <label className="ma-opt-pick">
                    <input
                      type={poll.multipleChoice ? "checkbox" : "radio"}
                      name={`poll-${poll.id}`}
                      checked={selected}
                      onChange={() => toggleSelect(poll, opt.id)}
                    />
                    <span>{opt.text}</span>
                  </label>
                ) : (
                  <div className="ma-opt-label">
                    <span>{opt.correct && <Check size={14}/>}{opt.text}</span>
                    {opt.votes !== undefined && <span className="ma-opt-count">{opt.votes} ({pct}%)</span>}
                  </div>
                )}
                {opt.votes !== undefined && <div className="ma-bar"><div className="ma-bar-fill" style={{ width: `${pct}%` }}/></div>}
                {!poll.anonymous && opt.voters && opt.voters.length > 0 && <small className="ma-voters">{opt.voters.map((v) => v.name).join(", ")}</small>}
              </li>;
            })}
          </ul>
          {poll.explanation && <p className="ma-explanation">{poll.explanation}</p>}
          {poll.quizSummary && poll.state === "closed" && <div className="ma-quiz-summary" data-testid="quiz-summary">
            <strong>{t("meet.interaction.quizScoreSummary", { correct: poll.quizSummary.correctCount, total: poll.quizSummary.totalResponses, accuracy: poll.quizSummary.accuracy })}</strong>
            {poll.quizSummary.scores && poll.quizSummary.scores.length > 0 && <ul className="ma-scores">
              {poll.quizSummary.scores.map((s) => <li key={s.userId}><span>{s.name}</span><span>{s.score}%</span></li>)}
            </ul>}
          </div>}
          <div className="ma-card-actions">
            {poll.state === "open" && !poll.hasVoted && <button type="button" className="ma-primary" disabled={busy || !chosen.length} onClick={() => void vote(poll)}>
              {t(isQuiz ? "meet.interaction.quizSubmit" : "meet.interaction.pollVote")}
            </button>}
            {host && poll.state === "open" && <button type="button" className="ma-outline" disabled={busy} onClick={() => void closePoll(poll.id)}>
              {t(isQuiz ? "meet.interaction.quizClose" : "meet.interaction.pollClose")}
            </button>}
          </div>
        </article>;
      })}
    </div>
  </div>;
}

/* ---- Q&A Queue Tab ---- */

function QaTab({ call, host }: { call: string; host: boolean }) {
  const t = useT();
  const [questions, setQuestions] = useState<QuestionView[]>([]);
  const [sort, setSort] = useState<QuestionSort>("popular");
  const [text, setText] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [answeringId, setAnsweringId] = useState<string>();
  const [answerText, setAnswerText] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void callCapability<{ questions: QuestionView[] }>("meet.question.list", { call, sort })
      .then((res) => setQuestions(res.questions), (err) => setProblem(errorText(err)));
  }, [call, sort]);
  useEffect(load, [load]);
  useLiveEvents(["meet.question.*"], load, load);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setProblem(undefined);
    setBusy(true);
    try {
      await callCapability("meet.question.submit", { call, text: text.trim(), anonymous });
      setText("");
      setAnonymous(false);
      load();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };

  const toggleVote = async (q: QuestionView) => {
    setProblem(undefined);
    try {
      await callCapability("meet.question.vote", { call, question: q.id, upvote: !q.upvotedByMe });
      load();
    } catch (error) { setProblem(errorText(error)); }
  };

  const markAnswered = async (qId: string) => {
    setProblem(undefined);
    setBusy(true);
    try {
      await callCapability("meet.question.answer", { call, question: qId, ...(answerText.trim() ? { answer: answerText.trim() } : {}) });
      setAnsweringId(undefined);
      setAnswerText("");
      load();
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };

  const toggleHide = async (q: QuestionView) => {
    setProblem(undefined);
    try {
      await callCapability("meet.question.hide", { call, question: q.id, hidden: q.state !== "hidden" });
      load();
    } catch (error) { setProblem(errorText(error)); }
  };

  return <div className="ma-section">
    {problem && <p className="ma-error" role="alert">{problem}</p>}
    <div className="ma-qa-bar">
      <label className="ma-sort">
        <span>{t("meet.interaction.qaSort")}</span>
        <SelectControl value={sort} onChange={(e) => setSort(e.target.value as QuestionSort)} aria-label={t("meet.interaction.qaSort")}>
          <option value="popular">{t("meet.interaction.qaSortPopular")}</option>
          <option value="oldest">{t("meet.interaction.qaSortOldest")}</option>
          <option value="newest">{t("meet.interaction.qaSortNewest")}</option>
        </SelectControl>
      </label>
    </div>
    <form className="ma-form" onSubmit={submit} data-testid="qa-form">
      <textarea
        className="ma-textarea"
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t("meet.interaction.qaPlaceholder")}
        aria-label={t("meet.interaction.qaPlaceholder")}
        maxLength={INTERACTION_LIMITS.maxQuestionLength}
      />
      <div className="ma-form-actions">
        <label className="ma-check"><input type="checkbox" checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)}/>{t("meet.interaction.qaAnonymous")}</label>
        <button type="submit" className="ma-primary" disabled={busy || !text.trim()}>{t("meet.interaction.qaPost")}</button>
      </div>
    </form>
    {!questions.length && <p className="ma-empty">{t("meet.interaction.qaEmpty")}</p>}
    <div className="ma-list">
      {questions.map((q) => <article key={q.id} className={`ma-card ${q.state === "hidden" ? "muted" : ""}`} data-testid="qa-card">
        <div className="ma-card-head">
          <span className="ma-qa-author">{q.author?.name ?? t("meet.interaction.anonymousBadge")}</span>
          {q.state !== "open" && <span className={`ma-pill ${q.state}`}>{t(q.state === "answered" ? "meet.interaction.qaAnswered" : "meet.interaction.qaHidden")}</span>}
        </div>
        <p className="ma-qa-text">{q.text}</p>
        {q.answerText && <p className="ma-explanation">{q.answerText}</p>}
        <div className="ma-qa-foot">
          <button type="button" className={`ma-upvote ${q.upvotedByMe ? "on" : ""}`} aria-pressed={q.upvotedByMe} disabled={q.state === "hidden"} onClick={() => void toggleVote(q)} data-testid="qa-upvote">
            <ArrowUp size={16}/><span>{q.upvotes}</span>
          </button>
          {host && <div className="ma-qa-mod">
            {q.state === "open" && <button type="button" className="ma-text-btn" onClick={() => { setAnsweringId(answeringId === q.id ? undefined : q.id); setAnswerText(""); }}>
              <Check size={16}/>{t("meet.interaction.qaMarkAnswered")}
            </button>}
            <button type="button" className="ma-text-btn" onClick={() => void toggleHide(q)} aria-label={t(q.state === "hidden" ? "meet.interaction.qaRestore" : "meet.interaction.qaHide")}>
              {q.state === "hidden" ? <Eye size={16}/> : <EyeOff size={16}/>}
            </button>
          </div>}
        </div>
        {host && answeringId === q.id && <div className="ma-answer-box">
          <input className="ma-input" value={answerText} onChange={(e) => setAnswerText(e.target.value)} placeholder={t("meet.interaction.qaAnswerPlaceholder")} aria-label={t("meet.interaction.qaAnswerPlaceholder")}/>
          <button type="button" className="ma-primary" disabled={busy} onClick={() => void markAnswered(q.id)}>{t("meet.interaction.qaConfirmAnswer")}</button>
        </div>}
      </article>)}
    </div>
  </div>;
}

/* ---- Breakout Rooms Tab ---- */

function BreakoutTab({ call, host, snapshot, breakout, onChanged }: {
  call: string;
  host: boolean;
  snapshot: CallSnapshot;
  breakout?: BreakoutSessionView;
  onChanged(): void;
}) {
  const t = useT();
  const [count, setCount] = useState(2);
  const [durationMinutes, setDurationMinutes] = useState(5);
  const [broadcastText, setBroadcastText] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<unknown>) => {
    setProblem(undefined);
    setBusy(true);
    try { await work(); onChanged(); }
    catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  };

  const isOpen = breakout?.state === "open" || breakout?.state === "closing";
  const hasDraft = breakout?.state === "draft" && breakout.rooms.length > 0;
  const admittedCount = snapshot.participants.filter((p) => p.admission === "admitted" && p.kind !== "agent").length;

  return <div className="ma-section" data-testid="breakout-tab">
    {problem && <p className="ma-error" role="alert">{problem}</p>}
    {host && !isOpen && <div className="ma-form">
      <label className="ma-field">
        <span>{t("meet.interaction.breakoutRoomCount")}</span>
        <input
          type="number"
          min={1}
          max={INTERACTION_LIMITS.maxBreakoutRooms}
          value={count}
          onChange={(e) => setCount(Math.max(1, Math.min(INTERACTION_LIMITS.maxBreakoutRooms, Number(e.target.value) || 1)))}
          className="ma-input"
        />
      </label>
      <label className="ma-field">
        <span>{t("meet.interaction.breakoutTimerMinutes")}</span>
        <input
          type="number"
          min={1}
          max={240}
          value={durationMinutes}
          onChange={(e) => setDurationMinutes(Math.max(1, Math.min(240, Number(e.target.value) || 1)))}
          className="ma-input"
        />
      </label>
      <div className="ma-form-actions">
        <button type="button" className="ma-outline" disabled={busy} data-testid="breakout-create-btn" onClick={() => void run(() => callCapability("meet.breakout.create", { call, count, shuffle: true }))}>
          {t("meet.interaction.breakoutCreateShuffle")}
        </button>
        {hasDraft && <button type="button" className="ma-primary" disabled={busy} data-testid="breakout-open-btn" onClick={() => void run(() => callCapability("meet.breakout.open", { call, durationSeconds: durationMinutes * 60, countdownSeconds: 30 }))}>
          {t("meet.interaction.breakoutOpen")}
        </button>}
      </div>
      <p className="ma-hint">{t("meet.interaction.breakoutPeopleHint", { count: admittedCount })}</p>
    </div>}

    {host && isOpen && <div className="ma-form">
      <div className="ma-broadcast-row">
        <input
          className="ma-input"
          value={broadcastText}
          onChange={(e) => setBroadcastText(e.target.value)}
          placeholder={t("meet.interaction.broadcastPlaceholder")}
          aria-label={t("meet.interaction.broadcastPlaceholder")}
        />
        <button type="button" className="ma-primary" disabled={busy || !broadcastText.trim()} data-testid="breakout-broadcast-btn" onClick={() => void run(async () => {
          await callCapability("meet.breakout.broadcast", { call, text: broadcastText.trim() });
          setBroadcastText("");
        })}>
          <Send size={16}/>{t("meet.interaction.broadcastSend")}
        </button>
      </div>
      <div className="ma-form-actions">
        <button type="button" className="ma-outline" disabled={busy} onClick={() => void run(() => callCapability("meet.breakout.close", { call, countdownSeconds: 30 }))}>
          {t("meet.interaction.breakoutCountdown30")}
        </button>
        <button type="button" className="ma-danger" disabled={busy} data-testid="breakout-close-btn" onClick={() => void run(() => callCapability("meet.breakout.close", { call }))}>
          {t("meet.interaction.breakoutCloseNow")}
        </button>
      </div>
    </div>}

    {!breakout?.rooms.length && <p className="ma-empty">{t("meet.interaction.breakoutEmpty")}</p>}

    {breakout && breakout.rooms.length > 0 && <div className="ma-list">
      {breakout.rooms.map((room) => <article key={room.id} className="ma-card" data-testid="breakout-room-card">
        <div className="ma-card-head">
          <h3>{room.name}</h3>
          <span className="ma-pill">{room.participants.length}</span>
        </div>
        {room.help && <p className="ma-help-tag" data-testid="breakout-room-help">
          <Bell size={14}/>{t("meet.interaction.breakoutHelpAlert", { room: room.name, name: room.help.by.name })}
          {room.help.message ? ` — ${room.help.message}` : ""}
        </p>}
        <p className="ma-voters">
          {room.participants.length ? room.participants.map((p) => p.name).join(", ") : t("meet.interaction.breakoutNoMembers")}
        </p>
        {isOpen && breakout.myRoom === room.id && !host && <div className="ma-card-actions">
          <button type="button" className="ma-outline" disabled={busy} data-testid="breakout-help-btn" onClick={() => void run(() => callCapability("meet.breakout.help", { call, room: room.id }))}>
            <Bell size={16}/>{t("meet.interaction.breakoutAskHelp")}
          </button>
        </div>}
      </article>)}
    </div>}
  </div>;
}
