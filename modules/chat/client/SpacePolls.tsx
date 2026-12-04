import type { ChatPerson, ConversationView } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, Clock3, ListChecks, Lock, Plus, X } from "@open-workspace/client-core/ui/icons";
import { POLL_OPTION_MAX, POLL_OPTION_MIN, type ChatPollView } from "@open-workspace/core/space-async";
import { useEffect, useState, type FormEvent } from "react";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";

/*
 * Polls in Chat (CA7; requirements-agent-host, AGH-260; HAT-96):
 * - `CreatePollDialog`: lets any member who may post create a poll (2-10 options, single or multi-choice, named or
 *   anonymous, optional closing time) with no agent or model required.
 * - `PollCard`: renders a live poll card inside a timeline or thread message with vote bars, interactive voting,
 *   anonymous badge, non-voter reminder, and close button.
 */

export function CreatePollDialog({ conversation, thread, onClose, onCreated }: {
  conversation: ConversationView; thread?: string; onClose(): void; onCreated(poll: ChatPollView): void;
}) {
  const t = useT();
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [multiple, setMultiple] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [closeInMinutes, setCloseInMinutes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const filledOptions = options.map((o) => o.trim()).filter(Boolean);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const minutes = closeInMinutes.trim() ? Number(closeInMinutes.trim()) : undefined;
      const result = await chatApi.createPoll(conversation.id, {
        ...(thread ? { thread } : {}),
        question: question.trim(),
        options: filledOptions,
        multiple,
        anonymous,
        ...(minutes !== undefined && Number.isFinite(minutes) ? { closeInMinutes: Math.floor(minutes) } : {}),
      });
      onCreated(result.poll);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("chat.poll.createTitle")} onClose={onClose} wide className="ch-poll-dialog">
    <form className="ch-async-form" onSubmit={(event) => void submit(event)}>
      <label className="ch-label">
        {t("chat.poll.questionField")}
        <input value={question} maxLength={300} required disabled={busy} placeholder={t("chat.poll.questionPlaceholder")}
          onChange={(event) => setQuestion(event.target.value)}/>
      </label>
      <fieldset className="ch-async-fieldset">
        <legend>{t("chat.poll.optionsField")}</legend>
        {options.map((value, index) => <div key={index} className="ch-async-option-row">
          <input aria-label={t("chat.poll.optionLabel", { number: index + 1 })} value={value} maxLength={200} disabled={busy}
            placeholder={t("chat.poll.optionPlaceholder", { number: index + 1 })}
            onChange={(event) => setOptions(options.map((each, at) => at === index ? event.target.value : each))}/>
          {options.length > POLL_OPTION_MIN && <button type="button" className="ch-icon-button" disabled={busy}
            aria-label={t("chat.poll.removeOption", { number: index + 1 })}
            onClick={() => setOptions(options.filter((_each, at) => at !== index))}><X size={16}/></button>}
        </div>)}
        {options.length < POLL_OPTION_MAX && <button type="button" className="text-button" disabled={busy}
          onClick={() => setOptions([...options, ""])}><Plus size={16}/> {t("chat.poll.addOption")}</button>}
      </fieldset>
      <label className="ch-check">
        <input type="checkbox" checked={multiple} disabled={busy} onChange={(event) => setMultiple(event.target.checked)}/>
        <span>{t("chat.poll.multiple")}</span>
      </label>
      <label className="ch-check">
        <input type="checkbox" checked={anonymous} disabled={busy} onChange={(event) => setAnonymous(event.target.checked)}/>
        <span><strong>{t("chat.poll.anonymous")}</strong><small>{t("chat.poll.anonymousMeans")}</small></span>
      </label>
      <label className="ch-label">
        {t("chat.poll.closeInField")}
        <input type="number" min={1} max={43200} value={closeInMinutes} disabled={busy} placeholder={t("chat.poll.closeInPlaceholder")}
          onChange={(event) => setCloseInMinutes(event.target.value)}/>
      </label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("chat.cancel")}</button>
        <button type="submit" className="primary-button" disabled={busy || !question.trim() || filledOptions.length < POLL_OPTION_MIN}>
          {busy ? t("chat.poll.creating") : t("chat.poll.createSubmit")}
        </button>
      </div>
    </form>
  </Dialog>;
}

export function PollCard({ poll: initial, conversation, me, people }: {
  poll: ChatPollView; conversation: ConversationView; me: string; people: Map<string, ChatPerson>;
}) {
  const t = useT();
  const locale = useLocale();
  const [poll, setPoll] = useState(initial);
  const [picked, setPicked] = useState<number[]>(initial.myVotes ?? []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    setPoll(initial);
    if (!initial.anonymous) setPicked(initial.myVotes ?? []);
  }, [initial]);

  const open = poll.state === "open";
  const canManage = poll.createdBy === me || conversation.role === "manager";
  const lockedAnon = poll.anonymous && poll.hasVoted;
  const needsSubmitButton = poll.multiple || poll.anonymous;

  async function submitVote(indices: number[]) {
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const updated = await chatApi.votePoll(conversation.id, poll.id, indices);
      setPoll(updated.poll);
      if (!updated.poll.anonymous) setPicked(updated.poll.myVotes ?? []);
      else setPicked([]);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function closeNow() {
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const updated = await chatApi.closePoll(conversation.id, poll.id);
      setPoll(updated.poll);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function remind() {
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const result = await chatApi.remindPoll(conversation.id, poll.id);
      setStatus(result.reminded.length ? t("chat.poll.reminded", { count: result.reminded.length }) : t("chat.poll.everyoneVoted"));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  function togglePick(index: number) {
    if (poll.multiple) {
      setPicked((current) => current.includes(index) ? current.filter((i) => i !== index) : [...current, index].sort((a, b) => a - b));
    } else {
      setPicked([index]);
    }
  }

  const totalVotes = poll.options.reduce((sum, opt) => sum + opt.count, 0);

  return <section className="ch-card ch-async-card ch-poll-card" data-poll={poll.id} data-state={poll.state}
    aria-label={t("chat.poll.cardLabel", { question: poll.question })}>
    <header className="ch-async-head">
      <ListChecks size={18} aria-hidden/>
      <div className="ch-async-title">
        <strong>{poll.question}</strong>
        <small>
          {poll.multiple ? t("chat.poll.multiBadge") : t("chat.poll.singleBadge")}
          {poll.anonymous && <> · <Lock size={12} aria-hidden/> {t("chat.poll.anonymousBadge")}</>}
          {poll.closesAt !== undefined && open && <> · <Clock3 size={12} aria-hidden/> {t("chat.poll.closesAt", { time: displayDate(poll.closesAt, locale, { dateStyle: "short", timeStyle: "short" }) })}</>}
        </small>
      </div>
      <span className="ch-chip" role="status">{t(`chat.poll.state.${poll.state}`)}</span>
    </header>
    <ul className="ch-poll-options">
      {poll.options.map((option) => {
        const denominator = poll.multiple ? Math.max(1, poll.totalVoters) : Math.max(1, totalVotes);
        const pct = poll.totalVoters > 0 ? Math.round((option.count / denominator) * 100) : 0;
        const selected = !poll.anonymous ? (poll.myVotes ?? []).includes(option.index) : picked.includes(option.index);
        const voterNames = !poll.anonymous && option.voters?.length
          ? option.voters.map((id) => people.get(id)?.name ?? id).join(", ")
          : "";
        return <li key={option.index} className={`ch-poll-option ${selected ? "selected" : ""}`}>
          <div className="ch-poll-bar" style={{ width: `${Math.min(100, pct)}%` }} aria-hidden/>
          <div className="ch-poll-option-row">
            {open && !lockedAnon ? (
              needsSubmitButton ? (
                <label className="ch-poll-pick">
                  <input type={poll.multiple ? "checkbox" : "radio"} name={`poll-${poll.id}`} checked={picked.includes(option.index)}
                    disabled={busy} onChange={() => togglePick(option.index)}/>
                  <span>{option.text}</span>
                </label>
              ) : (
                <button type="button" className="ch-poll-vote-btn" aria-pressed={selected} disabled={busy}
                  onClick={() => void submitVote(selected ? [] : [option.index])}>
                  {selected && <Check size={14} aria-hidden/>}
                  <span>{option.text}</span>
                </button>
              )
            ) : (
              <span className="ch-poll-option-text">{selected && <Check size={14} aria-hidden/>}{option.text}</span>
            )}
            <span className="ch-poll-count">{t("chat.poll.voteCount", { count: option.count, pct })}</span>
          </div>
          {voterNames && <small className="ch-poll-voters">{voterNames}</small>}
        </li>;
      })}
    </ul>
    {open && needsSubmitButton && !lockedAnon && <div className="ch-async-submit-row">
      <button type="button" className="primary-button" disabled={busy || !picked.length} onClick={() => void submitVote(picked)}>
        {t("chat.poll.castVote")}
      </button>
    </div>}
    {lockedAnon && open && <p className="ch-note" role="status">{t("chat.poll.anonVoted")}</p>}
    {status && <p className="ch-note" role="status">{status}</p>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    <footer className="ch-async-foot">
      <span>{t("chat.poll.votersTotal", { count: poll.totalVoters })}</span>
      {open && canManage && <div className="ch-async-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => void remind()}>{t("chat.poll.remind")}</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => void closeNow()}>{t("chat.poll.close")}</button>
      </div>}
    </footer>
  </section>;
}
