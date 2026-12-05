import { useState } from "react";
import type { Availability } from "@open-workspace/core/capability";
import type { MailAiReplyResult, MailAiSuggestTimesResult, MailAiSummaryResult, MailAiTimeSlot, MailMessage } from "@open-workspace/mail-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { CalendarDays, Check, MessageCircleReply, Sparkles, X } from "@open-workspace/client-core/ui/icons";
import { mailApi } from "./api";

/*
 * Thread-level Mail AI widgets (BP24; MAI-001, MAI-003, MAI-004):
 * - Summarize thread card (overview, concise bullets, extracted action items)
 * - Suggest meeting times card (real Calendar free/busy slots, one-click Calendar booking, insert into reply)
 * - Context-sensitive reply proposals (3 editable reply suggestions + save to Drafts, never auto-sending)
 */

export function ThreadAiTools({
  mailbox,
  message,
  canSend,
  assistant,
  timeZone,
  panelOpen,
  onTogglePanel,
  onReplyWithText,
  onDraftSaved,
}: {
  mailbox: string;
  message: MailMessage;
  canSend: boolean;
  assistant?: Availability;
  timeZone: string;
  panelOpen: boolean;
  onTogglePanel: () => void;
  onReplyWithText: (message: MailMessage, text: string) => void;
  onDraftSaved: (notice: string) => void;
}) {
  const t = useT();
  const ready = assistant?.state === "ready";
  const reason = ready ? undefined : assistant?.reason || t("mail.ai.unavailable");

  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summary, setSummary] = useState<MailAiSummaryResult>();
  const [summaryProblem, setSummaryProblem] = useState("");

  const [timesBusy, setTimesBusy] = useState(false);
  const [times, setTimes] = useState<MailAiSuggestTimesResult>();
  const [timesProblem, setTimesProblem] = useState("");
  const [bookingSlot, setBookingSlot] = useState<string>();
  const [bookedSlots, setBookedSlots] = useState<Record<string, string>>({});

  const [replyBusy, setReplyBusy] = useState(false);
  const [replies, setReplies] = useState<MailAiReplyResult>();
  const [replyProblem, setReplyProblem] = useState("");
  const [savingDraft, setSavingDraft] = useState(false);

  async function runSummarize() {
    if (summaryBusy || reason) return;
    setSummaryBusy(true);
    setSummaryProblem("");
    try {
      setSummary(await mailApi.aiSummarize(mailbox, message.id));
    } catch (failure) {
      setSummaryProblem(errorText(failure));
    } finally {
      setSummaryBusy(false);
    }
  }

  async function runSuggestTimes() {
    if (timesBusy || reason) return;
    setTimesBusy(true);
    setTimesProblem("");
    try {
      setTimes(await mailApi.aiSuggestTimes({ mailbox, message: message.id, timeZone }));
    } catch (failure) {
      setTimesProblem(errorText(failure));
    } finally {
      setTimesBusy(false);
    }
  }

  async function bookSlot(slot: MailAiTimeSlot) {
    if (bookingSlot || bookedSlots[slot.start]) return;
    setBookingSlot(slot.start);
    setTimesProblem("");
    try {
      const created = await callCapability<{ id: string }>("calendar.event.create", {
        title: times?.meetingTitle || message.subject || t("mail.ai.times.defaultTitle"),
        time: { kind: "zoned", start: slot.localStart, end: slot.localEnd, timeZone: slot.timeZone },
        description: t("mail.ai.times.eventDescription", { subject: message.subject || t("mail.web.noSubject") }),
      });
      setBookedSlots((prev) => ({ ...prev, [slot.start]: created.id }));
    } catch (failure) {
      setTimesProblem(errorText(failure));
    } finally {
      setBookingSlot(undefined);
    }
  }

  async function runSuggestReplies() {
    if (replyBusy || reason || !canSend) return;
    setReplyBusy(true);
    setReplyProblem("");
    try {
      setReplies(await mailApi.aiReply({ mailbox, message: message.id, mode: "suggest" }));
    } catch (failure) {
      setReplyProblem(errorText(failure));
    } finally {
      setReplyBusy(false);
    }
  }

  async function saveReplyDraft(text: string) {
    if (savingDraft || !canSend) return;
    setSavingDraft(true);
    setReplyProblem("");
    try {
      await mailApi.saveDraft({
        mailbox,
        reply: message.id,
        to: replies?.to ?? [],
        cc: [],
        bcc: [],
        subject: replies?.subject ?? `Re: ${message.subject}`,
        text,
        attachments: [],
        keep: [],
      });
      onDraftSaved(t("mail.ai.reply.savedDraft"));
    } catch (failure) {
      setReplyProblem(errorText(failure));
    } finally {
      setSavingDraft(false);
    }
  }

  return <div className="ml-ai-zone">
    <div className="ml-ai-bar" role="group" aria-label={t("mail.ai.threadActions")}>
      <button type="button" className="ml-ai-pill" disabled={Boolean(reason) || summaryBusy} title={reason ?? t("mail.ai.summary.action")}
        onClick={() => void runSummarize()}>
        <Sparkles size={16} aria-hidden="true"/><span>{t(summaryBusy ? "mail.ai.summary.working" : "mail.ai.summary.action")}</span>
      </button>
      <button type="button" className="ml-ai-pill" disabled={Boolean(reason) || timesBusy} title={reason ?? t("mail.ai.times.action")}
        onClick={() => void runSuggestTimes()}>
        <CalendarDays size={16} aria-hidden="true"/><span>{t(timesBusy ? "mail.ai.times.working" : "mail.ai.times.action")}</span>
      </button>
      <button type="button" className="ml-ai-pill" disabled={Boolean(reason) || !canSend || replyBusy}
        title={reason ?? (!canSend ? t("mail.web.readOnly") : t("mail.ai.reply.action"))}
        onClick={() => void runSuggestReplies()}>
        <MessageCircleReply size={16} aria-hidden="true"/><span>{t(replyBusy ? "mail.ai.reply.working" : "mail.ai.reply.action")}</span>
      </button>
      <button type="button" className={`ml-ai-pill ${panelOpen ? "active" : ""}`} aria-pressed={panelOpen} onClick={onTogglePanel}>
        <Sparkles size={16} aria-hidden="true"/><span>{t("mail.ai.panel.open")}</span>
      </button>
    </div>
    {reason && <p className="ml-why ml-ai-reason">{reason}</p>}

    {(summary || summaryProblem) && <section className="ml-ai-card" aria-label={t("mail.ai.summary.title")}>
      <header className="ml-ai-card-head">
        <Sparkles size={16} aria-hidden="true"/>
        <h3>{t("mail.ai.summary.title")}</h3>
        <button type="button" className="ml-round small" aria-label={t("mail.read.close")} onClick={() => { setSummary(undefined); setSummaryProblem(""); }}><X size={16}/></button>
      </header>
      {summaryProblem && <p className="ml-problem" role="alert">{summaryProblem}</p>}
      {summary && <>
        <p className="ml-ai-overview">{summary.summary}</p>
        {summary.bullets.length > 0 && <ul className="ml-ai-bullets">
          {summary.bullets.map((bullet, idx) => <li key={idx}>{bullet}</li>)}
        </ul>}
        {summary.actionItems.length > 0 && <div className="ml-ai-subblock">
          <h4>{t("mail.ai.summary.actionItems")}</h4>
          <ul className="ml-ai-actions-list">
            {summary.actionItems.map((item, idx) => <li key={idx}>
              <span>{item.text}</span>
              {item.owner && <span className="ml-ai-meta">{item.owner}</span>}
              {item.due && <span className="ml-ai-meta">{item.due}</span>}
            </li>)}
          </ul>
        </div>}
      </>}
    </section>}

    {(times || timesProblem) && <section className="ml-ai-card" aria-label={t("mail.ai.times.title")}>
      <header className="ml-ai-card-head">
        <CalendarDays size={16} aria-hidden="true"/>
        <h3>{times?.meetingTitle || t("mail.ai.times.title")}</h3>
        <button type="button" className="ml-round small" aria-label={t("mail.read.close")} onClick={() => { setTimes(undefined); setTimesProblem(""); }}><X size={16}/></button>
      </header>
      {timesProblem && <p className="ml-problem" role="alert">{timesProblem}</p>}
      {times && <>
        <p className="ml-muted">
          {t("mail.ai.times.meta", { minutes: times.durationMinutes, zone: times.timeZone })}
          {times.calendarChecked ? ` · ${t("mail.ai.times.calendarChecked")}` : times.reason ? ` · ${times.reason}` : ""}
        </p>
        {times.slots.length > 0 ? <ul className="ml-ai-slots">
          {times.slots.map((slot) => {
            const booked = bookedSlots[slot.start];
            return <li key={slot.start} className="ml-ai-slot">
              <span>{slot.label}</span>
              <div className="ml-ai-slot-actions">
                {booked ? <a className="ml-text-button" href="#/calendar"><Check size={14} aria-hidden="true"/> {t("mail.ai.times.booked")}</a>
                  : <button type="button" className="ml-outlined" disabled={bookingSlot === slot.start} onClick={() => void bookSlot(slot)}>
                    {t(bookingSlot === slot.start ? "mail.ai.times.booking" : "mail.ai.times.book")}
                  </button>}
              </div>
            </li>;
          })}
        </ul> : <p className="ml-muted">{t("mail.ai.times.none")}</p>}
        {canSend && times.replySnippet && <div className="ml-ai-card-foot">
          <button type="button" className="ml-text-button" onClick={() => onReplyWithText(message, times.replySnippet)}>
            {t("mail.ai.times.insertReply")}
          </button>
        </div>}
      </>}
    </section>}

    {(replies || replyProblem) && <section className="ml-ai-card" aria-label={t("mail.ai.reply.title")}>
      <header className="ml-ai-card-head">
        <MessageCircleReply size={16} aria-hidden="true"/>
        <h3>{t("mail.ai.reply.title")}</h3>
        {replies?.crmUsed && <span className="ml-ai-badge">{t("mail.ai.crm.enriched")}</span>}
        <button type="button" className="ml-round small" aria-label={t("mail.read.close")} onClick={() => { setReplies(undefined); setReplyProblem(""); }}><X size={16}/></button>
      </header>
      {replyProblem && <p className="ml-problem" role="alert">{replyProblem}</p>}
      {replies && <>
        <div className="ml-ai-reply-list">
          {replies.suggestions.map((item, idx) => <article key={idx} className="ml-ai-reply-option">
            <header>
              <strong>{item.label}</strong>
              <span className="ml-ai-meta">{t(`mail.ai.tone.${item.tone}`)}</span>
            </header>
            <p>{item.text}</p>
            <div className="ml-ai-reply-buttons">
              <button type="button" className="ml-outlined" onClick={() => onReplyWithText(message, item.text)}>
                {t("mail.ai.reply.openDraft")}
              </button>
              <button type="button" className="ml-text-button" disabled={savingDraft} onClick={() => void saveReplyDraft(item.text)}>
                {t("mail.ai.reply.saveDraft")}
              </button>
            </div>
          </article>)}
        </div>
      </>}
    </section>}
  </div>;
}
