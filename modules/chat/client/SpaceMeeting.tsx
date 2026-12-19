import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import type { ChatPerson, ConversationView, SharedRole } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, Video } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { SpaceMeetingView } from "@open-workspace/core/space-meeting";
import { useEffect, useState } from "react";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";

/*
 * Arranging meetings from a Chat space (CA6; requirements-agent-host, AGH-250 to AGH-253; HAT-92 to HAT-95).
 * - `ArrangeMeetingDialog`: lets any non-guest member ask the space's agent to find up to three common times from
 *   members' free/busy schedules and working hours, without reading private event details.
 * - `MeetingProposalCard`: renders the proposed time-slot poll inside the thread (formatted in each reader's own time
 *   zone and locale, G7), lets members vote, and lets the asker confirm a chosen slot in person to book the Calendar
 *   event and Meet link.
 */

const durations = [15, 30, 45, 60] as const;

export function formatMeetingRange(start: string, end: string, locale: string) {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return `${start} – ${end}`;
  const day = displayDate(startMs, locale, { weekday: "short", month: "short", day: "numeric" });
  const from = displayDate(startMs, locale, { hour: "numeric", minute: "2-digit" });
  const to = displayDate(endMs, locale, { hour: "numeric", minute: "2-digit" });
  return `${day}, ${from} – ${to}`;
}

export function ArrangeMeetingDialog({ conversation, thread, me, onClose, onProposed }: {
  conversation: ConversationView; thread?: string; me: string; onClose(): void; onProposed(meeting: SpaceMeetingView): void;
}) {
  const t = useT();
  const members = conversation.people.filter((person) => !person.external);
  const [title, setTitle] = useState("");
  const [durationMinutes, setDurationMinutes] = useState<number>(30);
  const [selected, setSelected] = useState<string[]>(() => members.map((person) => person.id));
  const [agenda, setAgenda] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function togglePerson(id: string) {
    if (id === me) return;
    setSelected((current) => current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await chatApi.proposeMeeting(conversation.id, {
        ...(thread ? { thread } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        durationMinutes,
        people: selected,
        ...(agenda.trim() ? { agenda: agenda.trim() } : {}),
      });
      onProposed(result.meeting);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("chat.meeting.arrangeTitle")} onClose={onClose} wide className="ch-arrange-meeting-dialog">
    <form className="ch-arrange-form" onSubmit={(event) => void submit(event)}>
      <p className="ch-note">{t("chat.meeting.arrangeMeans")}</p>
      <label className="ch-label">
        {t("chat.meeting.titleField")}
        <input value={title} maxLength={200} disabled={busy} placeholder={t("chat.meeting.titlePlaceholder")} onChange={(event) => setTitle(event.target.value)}/>
      </label>
      <label className="ch-label">
        {t("chat.meeting.duration")}
        <SelectControl value={durationMinutes} disabled={busy} onChange={(event) => setDurationMinutes(Number(event.target.value))}>
          {durations.map((minutes) => <option key={minutes} value={minutes}>{t("chat.meeting.durationOption", { minutes })}</option>)}
        </SelectControl>
      </label>
      <fieldset className="ch-meeting-people">
        <legend>{t("chat.meeting.invitees")}</legend>
        {members.map((person) => <label key={person.id} className="ch-check">
          <input type="checkbox" checked={selected.includes(person.id)} disabled={busy || person.id === me} onChange={() => togglePerson(person.id)}/>
          <span><PersonChip id={person.id} name={person.name} size={22}/>{person.id === me ? ` (${t("chat.you")})` : ""}</span>
        </label>)}
      </fieldset>
      <label className="ch-label">
        {t("chat.meeting.agendaField")}
        <textarea value={agenda} rows={3} maxLength={4000} disabled={busy} placeholder={t("chat.meeting.agendaPlaceholder")} onChange={(event) => setAgenda(event.target.value)}/>
      </label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("chat.cancel")}</button>
        <button type="submit" className="primary-button" disabled={busy || !selected.length}>
          {busy ? t("chat.meeting.finding") : t("chat.meeting.findTimes")}
        </button>
      </div>
    </form>
  </Dialog>;
}

export function MeetingProposalCard({ proposal: initial, conversation, me, people, meetReady }: {
  proposal: SpaceMeetingView; conversation: ConversationView; me: string; people: Map<string, ChatPerson>; meetReady: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const [proposal, setProposal] = useState(initial);
  const [minutesShare, setMinutesShare] = useState<SharedRole>(initial.minutesShare ?? "viewer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setProposal(initial); }, [initial]);

  const isAsker = proposal.askedBy === me;
  const open = proposal.state === "proposed";

  async function toggleVote(index: number, voted: boolean) {
    setError("");
    setBusy(true);
    try {
      const updated = await chatApi.voteMeeting(conversation.id, proposal.id, index, !voted);
      setProposal(updated.meeting);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(index: number) {
    setError("");
    setBusy(true);
    try {
      const updated = await chatApi.confirmMeeting(conversation.id, proposal.id, index, { minutesShare });
      setProposal(updated.meeting);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const stateLabel = t(`chat.meeting.state.${proposal.state}`);
  const chosenSlot = proposal.chosenSlot !== undefined ? proposal.slots[proposal.chosenSlot] : undefined;

  return <section className="ch-card ch-meeting-poll" data-state={proposal.state} aria-label={t("chat.meeting.pollLabel", { title: proposal.title })}>
    <header className="ch-meeting-poll-head">
      <Video size={20} aria-hidden/>
      <div className="ch-meeting-poll-title">
        <strong>{proposal.title}</strong>
        <small>{t("chat.meeting.durationOption", { minutes: proposal.durationMinutes })}</small>
      </div>
      <span className="ch-chip" role="status">{stateLabel}</span>
    </header>
    {proposal.agenda && <p className="ch-meeting-agenda">{proposal.agenda}</p>}
    <ul className="ch-meeting-slots">
      {proposal.slots.map((slot) => {
        const voted = slot.votes.includes(me);
        const chosen = proposal.chosenSlot === slot.index;
        const voterNames = slot.votes.map((id) => people.get(id)?.name ?? t("chat.someone")).join(", ");
        return <li key={slot.index} className={`ch-meeting-slot ${chosen ? "chosen" : ""}`}>
          <div className="ch-meeting-slot-info">
            <span className="ch-meeting-slot-time">{formatMeetingRange(slot.start, slot.end, locale)}</span>
            <small className="ch-meeting-slot-votes" title={voterNames || undefined}>
              {t("chat.meeting.votes", { count: slot.votes.length })}
              {voterNames ? ` · ${voterNames}` : ""}
            </small>
          </div>
          <div className="ch-meeting-slot-actions">
            {open && <button type="button" className="text-button" disabled={busy} aria-pressed={voted} onClick={() => void toggleVote(slot.index, voted)}>
              {voted && <Check size={16} aria-hidden/>}{voted ? t("chat.meeting.voted") : t("chat.meeting.vote")}
            </button>}
            {open && isAsker && <button type="button" className="primary-button ch-meeting-confirm" disabled={busy} onClick={() => void confirm(slot.index)}>
              {t("chat.meeting.confirm")}
            </button>}
            {chosen && <span className="ch-chip ch-meeting-chosen">{t("chat.meeting.chosen")}</span>}
          </div>
        </li>;
      })}
    </ul>
    {open && isAsker && <div className="ch-meeting-confirm-options">
      <label className="ch-meeting-share-pick">
        <span>{t("chat.meeting.minutesAccess")}</span>
        <SelectControl value={minutesShare} disabled={busy} onChange={(event) => setMinutesShare(event.target.value as SharedRole)}>
          <option value="viewer">{t("chat.shared.viewer")}</option>
          <option value="editor">{t("chat.shared.editor")}</option>
        </SelectControl>
      </label>
    </div>}
    {!open && chosenSlot && <footer className="ch-meeting-poll-foot">
      <span>{formatMeetingRange(chosenSlot.start, chosenSlot.end, locale)}</span>
      {proposal.meetLink && (meetReady
        ? <a className="ch-card-open" href={proposal.meetLink} target={proposal.meetLink.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{t("chat.join")}</a>
        : <span className="ch-card-open disabled" title={t("chat.meetingWaits")}>{t("chat.join")}</span>)}
    </footer>}
    {error && <p className="ch-error" role="alert">{error}</p>}
  </section>;
}
