import { BookingDescription } from "./BookingDescription";
import { loadSkinPart } from "@open-workspace/client-core/interface";
import { Avatar, PeoplePicker, useDirectoryEntries, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { ScheduleHistory } from "./ScheduleHistory";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { appointmentMeetingType } from "@open-workspace/calendar-contracts/booking";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { Button } from "@open-workspace/client-core/ui/Button";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { AlignLeft, Bell, Building, CalendarDays, Check, Lock, Mail, Monitor, Paperclip, Pencil, Repeat, Trash2, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { MeetingAttachment } from "./MeetingAttachment";
import type { Instant, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { OccurrenceTimeConflict } from "@open-workspace/calendar-contracts/coexistence";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import { calendarApi, shareAudiences, type CalendarShareSubject, type AccessLevel, type AccessList, type CalendarKind, type CalendarView, type EventView, type Occurrence, type Response, type Scope, type ShareAudience } from "./api";
import { ScopeDialog } from "./EventDialog";
import { PersonChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { GuestList, ReminderField } from "./EventFields";
import { appointmentTime, ownTimeText, whenText } from "./format";
import { anchoredPopoverPosition } from "./layout";

/*
 * The event's details, as Google Calendar's event popover shows them (docs/ui/calendar.md: 496px, radius 28px, the
 * actions as 40px round buttons at the top right, a square in the event's color beside a 22px title); a calendar's
 * sharing, at Google Calendar's four levels; and a new calendar.
 */

function PersonalReminder({ event, saved }: { event: EventView; saved(minutes: number | null): void }) {
  const t = useT();
  const [choice, setChoice] = useState(event.reminderMinutes ?? null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function save(change: FormEvent) {
    change.preventDefault();
    setPending(true); setError("");
    try { saved((await calendarApi.reminder(event.id, choice)).minutes); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setPending(false); }
  }
  return <form className="cal-details-row" onSubmit={save}><Bell size={20} aria-hidden/><div>
    <ReminderField value={choice} change={setChoice}/>
    {choice !== event.reminderMinutes && <button className="cal-text-button" disabled={pending}>{t("calendar.reminder.save")}</button>}
    {error && <p role="alert">{error}</p>}
  </div></form>;
}

const preparationEvents = [["copilot", "agent", "acted"].join(".")];

interface PreparationChoice { enabled: boolean; allowed: boolean; version: number }
interface Preparation { file?: string; points?: { text: string; route: string }[] }

function PersonalBrief({ occurrence, offer }: { occurrence: Occurrence; offer: boolean }) {
  const t = useT();
  const { event, recurrenceId, start } = occurrence;
  const [brief, setBrief] = useState<Preparation>();
  const [choice, setChoice] = useState<PreparationChoice>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const read = useCallback(() => {
    void callCapability<Preparation>("copilot.meetingprep.get", { event, recurrenceId, start }).then(setBrief, () => {});
  }, [event, recurrenceId, start]);
  useEffect(read, [read]);
  useLiveEvents(preparationEvents, read, read);
  useEffect(() => {
    if (!offer) return;
    void callCapability<PreparationChoice>("copilot.meetingprep.settings", {}).then(setChoice, () => {});
  }, [offer]);
  async function enable() {
    if (!choice || busy) return;
    setBusy(true); setError("");
    try {
      await callCapability("copilot.agent.get", {});
      setChoice(await callCapability<PreparationChoice>("copilot.meetingprep.configure", { enabled: true, expectedVersion: choice.version }));
      read();
    } catch (problem) { setError(errorText(problem)); }
    finally { setBusy(false); }
  }
  if (brief?.file) return <div className="cal-details-row"><Paperclip size={20} aria-hidden/>
    <a href={`#/file/${encodeURIComponent(brief.file)}`}>{t("calendar.privateMeetingBrief")}</a></div>;
  if (brief?.points?.length) return <div className="cal-details-row"><Paperclip size={20} aria-hidden/><div>
    <strong>{t("calendar.privateMeetingBrief")}</strong><ul>{brief.points.map(point => <li key={point.route}><a href={"#" + point.route}>{point.text}</a></li>)}</ul>
  </div></div>;
  if (!offer || !choice?.allowed) return null;
  return <div className="cal-details-row"><Paperclip size={20} aria-hidden/><div>
    {choice.enabled ? <span role="status">{t("calendar.prep.enabled")}</span>
      : <Button variant="outlined" disabled={busy} onClick={() => void enable()}>{t("calendar.prep.enable")}</Button>}
    {error && <p role="alert">{error}</p>}
  </div></div>;
}

function OccurrenceConflictActions({ occurrence, zone, saved }: { occurrence: Occurrence; zone: TimeZoneId; saved(message: string): void }) {
  const t = useT();
  const locale = useLocale();
  const [conflict, setConflict] = useState<Partial<OccurrenceTimeConflict>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void calendarApi.occurrenceConflict(occurrence.event, occurrence.recurrenceId).then(result => {
      if (active) setConflict(result);
    }, failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [occurrence.event, occurrence.recurrenceId]);
  if (conflict?.pending) return <p role="status" className="cal-occurrence-conflict">{t("calendar.coex.timePending")}</p>;
  if (!conflict?.accountId || !conflict.revision || !conflict.owsStart || !conflict.owsEnd || !conflict.googleStart || !conflict.googleEnd) return error ? <p role="alert" className="cal-problem">{error}</p> : null;
  const { accountId, revision, googleStart, googleEnd } = conflict;
  function timeLabel(start: string, end: string) {
    if (start.length === 10) return whenText({ time: { kind: "allDay", start: start as PlainDate, end: end as PlainDate },
      start: occurrence.start, end: occurrence.end }, zone, locale);
    return appointmentTime({ start: start as Instant, end: end as Instant }, zone, locale, true);
  }
  const googleTime = timeLabel(googleStart, googleEnd);
  const localTime = timeLabel(conflict.owsStart, conflict.owsEnd);
  async function choose(keep: "ows" | "google") {
    setBusy(true);
    setError("");
    try {
      await calendarApi.resolveOccurrence({ accountId, event: occurrence.event, recurrenceId: occurrence.recurrenceId, revision, keep });
      saved(t("calendar.coex.timeSaved"));
    } catch (failure) {
      if (failure instanceof CapabilityRefusal && failure.code === "conflict") {
        try {
          await calendarApi.syncMeetings(accountId);
          setConflict(await calendarApi.occurrenceConflict(occurrence.event, occurrence.recurrenceId));
          setError(t("calendar.coex.reviewTimes"));
        } catch (refreshError) { setError(errorText(refreshError)); }
      } else {
        setError(errorText(failure));
        const latest = await calendarApi.occurrenceConflict(occurrence.event, occurrence.recurrenceId).catch(() => undefined);
        if (latest?.pending) setConflict(latest);
      }
    } finally { setBusy(false); }
  }
  return <section className="cal-occurrence-conflict" aria-label={t("calendar.coex.chooseTime")}>
    <strong>{t("calendar.coex.chooseTime")}</strong>
    <div><span>{localTime}</span><Button variant="outlined" disabled={busy} onClick={() => void choose("ows")}>{t("calendar.coex.keepOws")}</Button></div>
    <div><span>{googleTime}</span><Button variant="outlined" disabled={busy} onClick={() => void choose("google")}>{t("calendar.coex.keepGoogle")}</Button></div>
    {error && <p role="alert" className="cal-problem">{error}</p>}
  </section>;
}

export function EventDetails({ canAddMeet, featured, toggleFeatured, occurrence, anchor, highlighted, calendars, zone, onClose, onEdit, onDeleted }: {
  occurrence: Occurrence; anchor?: HTMLButtonElement; highlighted?: boolean; calendars: CalendarView[]; zone: TimeZoneId; onClose: () => void; onEdit: (event: EventView, attachMeet?: boolean) => void;
  canAddMeet?: boolean; featured?: boolean; toggleFeatured?(event: string): void; onDeleted: (message: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const [event, setEvent] = useState<EventView>();
  const [guestChanges, setGuestChanges] = useState(false);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [response, setResponse] = useState<Response | undefined>(occurrence.response);
  const [answering, setAnswering] = useState<Response>();
  const [updateText, setUpdateText] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const [savingUpdate, setSavingUpdate] = useState(false);
  const session = useSession();
  const me = session?.principal?.user.id;
  const isGuest = session?.principal?.workspace?.role === "guest";
  const floating = Boolean(anchor && typeof window !== "undefined" && window.innerWidth >= 768);
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!floating || !anchor || !popover) { setPos(undefined); return; }
    const panel = anchor.closest(".cal-panel");
    // Both the grid and the card can resize while event details and meeting links load.
    const place = () => {
      if (!anchor.isConnected) return;
      const next = anchoredPopoverPosition(anchor.getBoundingClientRect(), popover.offsetWidth, popover.offsetHeight, {
        width: window.innerWidth, height: window.innerHeight, panel: panel?.getBoundingClientRect(),
      });
      setPos(current => current?.left === next.left && current.top === next.top ? current : next);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popover);
    observer.observe(anchor);
    if (panel) {
      observer.observe(panel);
      panel.addEventListener("scroll", place, true);
    }
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      panel?.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [floating, anchor]);
  useEffect(() => {
    if (!floating) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (asking || answering || guestChanges) return;
      if (popoverRef.current?.contains(ev.target as Node)) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (asking || answering || guestChanges) return;
      if (ev.key === "Escape" && !composing(ev)) { ev.preventDefault(); onClose(); }
    };
    const timer = window.setTimeout(() => document.addEventListener("pointerdown", onPointerDown), 0);
    window.addEventListener("keydown", onKey);
    return () => { window.clearTimeout(timer); document.removeEventListener("pointerdown", onPointerDown); window.removeEventListener("keydown", onKey); };
  }, [floating, asking, answering, guestChanges, onClose]);
  useEffect(() => {
    void calendarApi.event(occurrence.event).then((loaded) => {
      setEvent(loaded);
      const unanswered = loaded.occurrences?.find(entry => entry.recurrenceId === occurrence.recurrenceId)?.unanswered;
      const mine = loaded.responses?.find(entry => entry.person === me && entry.recurrenceId === occurrence.recurrenceId)
        ?? (me && unanswered?.includes(me) ? undefined : loaded.responses?.find(entry => entry.person === me && !entry.recurrenceId));
      if (mine) {
        setResponse(mine.response);
        if (mine.update !== undefined) setUpdateText(mine.update);
      }
    }, (failure: Error) => setProblem(failure.message));
  }, [occurrence.event, occurrence.recurrenceId, me]);
  const calendar = calendars.find((entry) => entry.id === occurrence.calendar);
  const title = occurrence.hidden ? t("calendar.busy") : occurrence.title || t("calendar.noTitle");
  // Its own time and zone, named where they read otherwise than the viewer's (G7): each attendee sees their own clock first.
  const ownTime = ownTimeText(occurrence, zone, locale);
  const remove = async (scope?: Scope) => {
    try {
      await calendarApi.remove({ event: occurrence.event, ...(scope && scope !== "all" ? { scope, recurrenceId: occurrence.recurrenceId } : {}) });
      onDeleted(t("calendar.deleted"));
    } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
  };
  // Those invited to this occurrence alone are its guests too, and answer for it alone (G7).
  const exception = event?.occurrences?.find((entry) => entry.recurrenceId === occurrence.recurrenceId);
  const alone = exception?.attendees ?? [];
  const guests = event ? [...event.attendees.filter(person => !exception?.excluded?.includes(person.id)), ...alone.filter((person) => !event.attendees.some((other) => other.id === person.id))] : [];
  const invitedToAll = !occurrence.recurring || Boolean(event?.attendees.some((person) => person.id === me));
  const agentDisabledReason = isGuest
    ? t("calendar.agent.guestDisabled")
    : event?.allowAttendingAgents === false
      ? t("calendar.agent.hostDisabled")
      : undefined;
  const respond = async (answer: Response, scope?: Scope, update?: string) => {
    setProblem(undefined);
    setSavedNotice(false);
    try {
      await calendarApi.respond({
        event: occurrence.event,
        response: answer,
        ...(scope === "this" ? { recurrenceId: occurrence.recurrenceId } : {}),
        ...(answer === "agent" && update !== undefined ? { update } : {}),
      });
      setResponse(answer);
      const refreshed = await calendarApi.event(occurrence.event).catch(() => undefined);
      if (refreshed) setEvent(refreshed);
      if (answer === "agent") setSavedNotice(true);
    } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
  };
  // Google Calendar asks whether an answer to a repeating event is for this event or all of them.
  const answer = (choice: Response) => occurrence.recurring && invitedToAll
    ? setAnswering(choice)
    : void respond(choice, occurrence.recurring ? "this" : undefined, choice === "agent" ? updateText : undefined);
  const saveUpdate = async (formEvent: FormEvent) => {
    formEvent.preventDefault();
    setSavingUpdate(true);
    try {
      await respond("agent", occurrence.recurring && !invitedToAll ? "this" : undefined, updateText);
    } finally {
      setSavingUpdate(false);
    }
  };
  const responseOf = (personId: string) =>
    event?.responses?.find((entry) => entry.person === personId && entry.recurrenceId === occurrence.recurrenceId)
    ?? (exception?.unanswered?.includes(personId) ? undefined : event?.responses?.find((entry) => entry.person === personId && !entry.recurrenceId));
  const body = <div data-anchor-highlight={highlighted ? "true" : undefined} data-event-id={occurrence.event} data-calendar-id={occurrence.calendar} data-occurrence-start={occurrence.start}>
    <div className="cal-details-actions">
      {event && !event.canEdit && (event.guestPermissions?.modify || event.guestPermissions?.invite) &&
        <button type="button" className="cal-round" aria-label={t(event.guestPermissions.modify ? "calendar.editEvent" : "calendar.guestInvite")}
          onClick={() => setGuestChanges(true)}><Pencil size={20}/></button>}
      {occurrence.canEdit && event && <button type="button" className="cal-round" aria-label={t("calendar.editEvent")} title={t("calendar.editEvent")} onClick={() => onEdit(event)}><Pencil size={20}/></button>}
      {occurrence.canEdit && <button type="button" className="cal-round" aria-label={t("calendar.deleteEvent")} title={t("calendar.deleteEvent")}
        onClick={() => occurrence.recurring ? setAsking(true) : void remove()}><Trash2 size={20}/></button>}
      <button type="button" className="cal-round" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <div className="cal-details-title">
      <span className="cal-swatch" style={{ background: occurrence.color }} aria-hidden/>
      <div>
        <h2 id={heading}>{title}</h2>
        <p>{whenText(occurrence, zone, locale)}</p>
        {ownTime && <p className="cal-muted" data-testid="event-own-time">{t("calendar.details.ownTime", { time: ownTime, zone: occurrence.time.kind === "zoned" ? occurrence.time.timeZone : "" })}</p>}
        {occurrence.recurring && <p className="cal-muted"><Repeat size={14} aria-hidden/> {t("calendar.repeats")}</p>}
        {occurrence.applied && occurrence.applied !== "exact" && <p className="cal-muted">{t(`calendar.applied.${occurrence.applied}`)}</p>}
      </div>
    </div>
    {occurrence.recurring && occurrence.canEdit && calendar?.owner.id === me && <OccurrenceConflictActions key={occurrence.id} occurrence={occurrence} zone={zone} saved={onDeleted}/>}
    {event && occurrence.canEdit && canAddMeet && !event.attachments.some(link => link.type === appointmentMeetingType) &&
      <button type="button" className="cal-text-button cal-invite-group" onClick={() => onEdit(event, true)}><Video size={17}/>{t("calendar.meet.add")}</button>}
    {event && toggleFeatured && <button type="button" className="cal-text-button cal-invite-group" aria-pressed={featured}
      onClick={() => toggleFeatured(event.id)}>{t(featured ? "calendar.project.unpin" : "calendar.project.pin")}</button>}
    <ScheduleHistory changes={event?.scheduleChanges}/>
    {event?.reminderMinutes !== undefined && !occurrence.hidden && <PersonalReminder key={event.id} event={event} saved={reminderMinutes => setEvent({ ...event, reminderMinutes })}/>}
    {!occurrence.hidden && <PersonalBrief key={occurrence.id} occurrence={occurrence}
      offer={Boolean(event?.attachments.some(item => item.type === appointmentMeetingType) && Date.parse(occurrence.start) > Date.now() &&
        occurrence.response !== "declined" && (occurrence.invited || calendars.some(cal => cal.id === occurrence.calendar && cal.primary)))}/>}
    {event && event.attachments.filter((item) => item.type === appointmentMeetingType).map((item) => <div key={item.id} className="cal-details-row">
      <Video size={20} aria-hidden/><MeetingAttachment id={item.id}/>
    </div>)}
    {occurrence.location && <div className="cal-details-row"><Building size={20} aria-hidden/><span>{occurrence.location}</span></div>}
    {event?.eventKind && event.eventKind !== "default" && <div className="cal-details-row">
      <CalendarDays size={20} aria-hidden/>
      <span>{t(`calendar.eventKind.${event.eventKind}`)}{event.autoDecline ? ` · ${t("calendar.eventKind.autoDeclineShort")}` : ""}</span>
    </div>}
    {event?.resources && event.resources.length > 0 && <div className="cal-details-row">
      <Monitor size={20} aria-hidden/>
      <ul className="cal-resource-badges" aria-label={t("calendar.resource.selectedList")}>
        {event.resources.map((res) => (
          <li key={res.id} className="cal-guest-item">
            <span>{res.name}{res.buildingName ? ` · ${res.buildingName}` : ""}{res.floor ? ` ${res.floor}` : ""}</span>
            <span className={`cal-pill ${res.status === "accepted" ? "cal-pill-ok" : "cal-pill-err"}`} data-testid={`resource-status-${res.id}`}>
              {t(`calendar.resource.status.${res.status}`)}
            </span>
          </li>
        ))}
      </ul>
    </div>}
    {event?.mailSource && <div className="cal-details-row" data-testid="event-mail-provenance">
      <Mail size={20} aria-hidden/>
      <span>
        {t("calendar.mail.provenance", { subject: event.mailSource.subject })}{" "}
        <a href="#/mail">{t("calendar.mail.openInMail")}</a>
      </span>
    </div>}
    {occurrence.conferenceUrl && <div className="cal-details-row"><Video size={20} aria-hidden/><a href={occurrence.conferenceUrl} target="_blank" rel="noopener noreferrer">{t("calendar.coex.joinGoogle")}</a></div>}
    {event?.description && <div className="cal-details-row"><AlignLeft size={20} aria-hidden/><div className="cal-pre">{event.descriptionLines ? <BookingDescription lines={event.descriptionLines}/> : event.description}</div></div>}
    {guests.length > 0 && <div className="cal-details-row"><Users size={20} aria-hidden/>
      <div><span>{t("calendar.guestCount", { count: guests.length })}</span>
        <ul aria-label={t("calendar.guests")}>{guests.map((person) => {
          const rsvp = responseOf(person.id);
          return <li key={person.id} className="cal-guest-item">
            <PersonName id={person.id} entry={person.name ? { name: person.name } : undefined} className="cal-guest-person">
              <span className="cal-guest-avatar" aria-hidden="true">
                <Avatar entry={{ id: person.id, name: person.name ?? person.id, picture: person.picture, kind: "person" }} size={32}/>
                {(rsvp?.response === "accepted" || rsvp?.response === "declined") && <span className={`cal-rsvp-mark ${rsvp.response}`}>{rsvp.response === "accepted" ? <Check size={14}/> : <X size={14}/>}</span>}
              </span>
              <bdi>{person.name ?? person.id}</bdi>
            </PersonName>
            {rsvp?.response !== "agent" && <small className="cal-muted">{t(rsvp ? `calendar.response.${rsvp.response}` : "calendar.rsvpPending")}</small>}
            {rsvp?.declineMessage && <small className="cal-pre cal-decline-note">{rsvp.declineMessage}</small>}
            {rsvp?.response === "agent" && <span className="cal-agent-badge" data-testid="guest-attending-agent">
              <span className="cal-ai-mark">{t("calendar.agent.badge")}</span>
              {rsvp.label ?? t("calendar.agent.attendingLabel")}
            </span>}
          </li>;
        })}</ul></div>
    </div>}
    {event && event.attachments.some((item) => item.type !== appointmentMeetingType) && <div className="cal-details-row"><Paperclip size={20} aria-hidden/>
      <ul aria-label={t("calendar.attachments")}>{event.attachments.filter((item) => item.type !== appointmentMeetingType).map((item) => <li key={item.id}>
        {item.type.startsWith("drive.") ? <a href={`#/file/${encodeURIComponent(item.id)}`}>{t("calendar.openAttachment")}</a> : item.id}
      </li>)}</ul>
    </div>}
    <div className="cal-details-row"><CalendarDays size={20} aria-hidden/>
      <span>{occurrence.invited ? t("calendar.invited") : calendar?.name ?? occurrence.calendar}</span>
    </div>
    <div className="cal-details-row"><Lock size={20} aria-hidden/>
      <span>{occurrence.busy ? t("calendar.busy") : t("calendar.free")} · {t(`calendar.visibility.${occurrence.visibility}`)}</span>
    </div>
    {occurrence.invited && <div className="cal-rsvp-block">
      <div className="cal-rsvp" role="group" aria-label={t("calendar.going")}>
        <span>{t("calendar.going")}</span>
        <div className="cal-rsvp-choices">
          {(["accepted", "declined", "tentative"] as const).map((choice) => <button key={choice} type="button" className="cal-rsvp-choice" aria-pressed={response === choice}
            onClick={() => answer(choice)}>{t(`calendar.response.${choice}`)}</button>)}
          <button type="button" className="cal-rsvp-choice cal-rsvp-agent" data-testid="rsvp-send-agent" aria-pressed={response === "agent"}
            disabled={Boolean(agentDisabledReason)} title={agentDisabledReason}
            onClick={() => answer("agent")}>{t("calendar.response.agent")}</button>
        </div>
      </div>
      {agentDisabledReason && <p className="cal-agent-reason" data-testid="rsvp-agent-reason">{agentDisabledReason}</p>}
      {response === "agent" && !agentDisabledReason && <form className="cal-agent-update" onSubmit={(formEvent) => void saveUpdate(formEvent)}>
        <label className="cal-agent-update-label">
          <span>{t("calendar.agent.updateLabel")}</span>
          <textarea data-testid="rsvp-agent-update" value={updateText} maxLength={1000} rows={3}
            placeholder={t("calendar.agent.updatePlaceholder")}
            onChange={(change) => { setUpdateText(change.target.value); setSavedNotice(false); }}/>
        </label>
        <p className="cal-agent-hint">{t("calendar.agent.updateHint")}</p>
        <div className="cal-agent-update-actions">
          {savedNotice && <span className="cal-agent-saved" role="status">{t("calendar.agent.saved")}</span>}
          <Button type="submit" variant="filled" disabled={savingUpdate}>{t("calendar.agent.saveUpdate")}</Button>
        </div>
      </form>}
    </div>}
    {problem && <p className="cal-problem" role="alert">{problem}</p>}
    {answering && <ScopeDialog title={t("calendar.respondRecurring")} choices={["this", "all"]} onClose={() => setAnswering(undefined)}
      onChoose={(scope) => { const choice = answering; setAnswering(undefined); void respond(choice, scope, choice === "agent" ? updateText : undefined); }}/>}
    {guestChanges && event && <GuestChanges event={event} close={() => setGuestChanges(false)} saved={() => onDeleted(t("calendar.saved"))}/>}
    {asking && <ScopeDialog title={t("calendar.deleteRecurring")} onClose={() => setAsking(false)} onChoose={(scope) => { setAsking(false); void remove(scope); }}/>}
  </div>;
  const detailsClass = highlighted ? "cal-details cal-anchor-detail" : "cal-details";
  if (floating) {
    return <div ref={popoverRef} role="dialog" aria-labelledby={heading} className={`cal-floating-popover ${detailsClass}`}
      style={pos}>
      {body}
    </div>;
  }
  return <Modal className={detailsClass} labelledBy={heading} onClose={onClose}>{body}</Modal>;
}

/** Guests may change details or add people to the whole event. They never replace the existing roster. */
function GuestChanges({ event, close, saved }: { event: EventView; close(): void; saved(): void }) {
  const t = useT(), heading = useId();
  const [title, setTitle] = useState(event.title);
  const [location, setLocation] = useState(event.location ?? "");
  const [description, setDescription] = useState(event.description ?? "");
  const [added, setAdded] = useState<EventView["attendees"]>([]);
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const changes = {
    ...(title !== event.title && { title }),
    ...(location !== (event.location ?? "") && { location }),
    ...(description !== (event.description ?? "") && { description }),
    ...(added.length > 0 && { attendees: added.map(person => person.id) }),
  };
  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await calendarApi.update({ event: event.id, expectedVersion: event.version, ...changes });
      saved();
    } catch (error) { setProblem(errorText(error)); }
    finally { setSaving(false); }
  }
  return <Modal className="cal-event-dialog" labelledBy={heading} onClose={close}>
    <form onSubmit={save}>
      <h2 id={heading}>{t(event.guestPermissions?.modify ? "calendar.editEvent" : "calendar.guestInvite")}</h2>
      {event.recurrence && <p>{t("calendar.scope.all")}</p>}
      {event.guestPermissions?.modify && <>
        <div className="cal-row"><input aria-label={t("calendar.addTitle")} value={title} onChange={e => setTitle(e.target.value)}/></div>
        <div className="cal-row"><input aria-label={t("calendar.addLocation")} placeholder={t("calendar.addLocation")} value={location} onChange={e => setLocation(e.target.value)}/></div>
        <div className="cal-row"><textarea aria-label={t("calendar.addDescription")} placeholder={t("calendar.addDescription")} value={description} onChange={e => setDescription(e.target.value)}/></div>
      </>}
      {event.guestPermissions?.invite && <div className="cal-fields cal-guests">
        <PeoplePicker searchOnFocus={false} label={t("calendar.addGuests")} placeholder={t("calendar.addGuests")} kinds={["person"]}
          exclude={[...event.attendees, ...added].map(person => person.id)}
          onPick={entry => setAdded([...added, { id: entry.id, name: entry.name }])}/>
        <GuestList guests={added} remove={id => setAdded(current => current.filter(person => person.id !== id))}/>
      </div>}
      {problem && <p className="cal-problem" role="alert">{problem}</p>}
      <div className="cal-dialog-actions">
        <button type="button" className="cal-text-button" onClick={close}>{t("calendar.cancel")}</button>
        <button type="submit" className="cal-filled" disabled={saving || !Object.keys(changes).length}>{t("calendar.save")}</button>
      </div>
    </form>
  </Modal>;
}

const levels: AccessLevel[] = ["freeBusy", "read", "write", "manage"];

/** A calendar's settings and sharing: what the organization sees of it, and whom it is shared with at which level. */
void loadSkinPart("sharing");

export function SharingDialog({ calendar, onClose, onChanged }: { calendar: CalendarView; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const heading = useId();
  const [list, setList] = useState<AccessList>();
  const [current, setCurrent] = useState(calendar);
  const [audiences, setAudiences] = useState<ShareAudience[]>();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<{ entry: PickerEntry; subject: CalendarShareSubject }>();
  const picker = useRef<HTMLDivElement>(null);
  const returnToSearch = useRef(false);
  const [level, setLevel] = useState<AccessLevel>("freeBusy");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const ids = list ? [list.owner.id, ...list.entries.filter(({ subject }) => subject.kind !== TARGET_AUDIENCE_SUBJECT).map(({ subject }) => subject.id)] : [];
  const directory = useDirectoryEntries(ids);
  const searching = Boolean(query.trim());
  // Restore focus before the modal tries to recover it from the removed recipient controls.
  useLayoutEffect(() => {
    if (picked) {
      returnToSearch.current = true;
    } else if (returnToSearch.current && !busy) {
      returnToSearch.current = false;
      picker.current?.querySelector("input")?.focus();
    }
  }, [picked, busy]);
  useEffect(() => {
    void calendarApi.access(calendar.id).then(setList, (failure: Error) => setProblem(failure.message));
  }, [calendar.id]);
  useEffect(() => {
    if (searching && !audiences) void shareAudiences().then(setAudiences);
  }, [searching, audiences]);
  const additional: PickerEntry[] = (audiences ?? [])
    .filter(audience => audience.name.toLowerCase().includes(query.trim().toLowerCase()) && !list?.entries.some(({ subject }) => subject.kind === TARGET_AUDIENCE_SUBJECT && subject.id === audience.id))
    .map(({ id, name }) => ({ id, name, kind: "group", detail: t("workspace.share.anyoneInAudience", { name }) }));
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(undefined);
    try { await work(); onChanged(); } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const add = () => {
    if (!picked || busy) return;
    void act(async () => {
      setList(await calendarApi.share(calendar.id, picked.subject, level));
      setPicked(undefined);
    });
  };
  const identity = (entry: PickerEntry) => <>
    {entry.kind === "person" ? <PersonChip id={entry.id} name={entry.name} picture={entry.picture} size={32} avatarOnly defer/> : <Avatar entry={entry}/>}
    <span className="sh-who"><strong>{entry.name}</strong><small>{entry.detail ?? entry.email ?? (entry.kind === "group" ? t("calendar.team.groupTag") : "")}</small></span>
  </>;
  const options = levels.map(choice => <option key={choice} value={choice}>{t(`calendar.level.${choice}`)}</option>);
  return <Modal className="sh-dialog cal-sharing" labelledBy={heading} onClose={onClose}>
    <div className="sh-head">
      <h2 id={heading}>{t("calendar.sharingOf", { name: calendar.name })}</h2>
      <button type="button" className="sh-icon" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </div>
    {problem && <p className="sh-error" role="alert">{problem}</p>}
    {picked ? <>
      <div className="sh-general">{identity(picked.entry)}
        <button type="button" className="sh-icon" disabled={busy} aria-label={t("workspace.share.removeName", { name: picked.entry.name })} onClick={() => setPicked(undefined)}><X size={18}/></button>
      </div>
      <label className="cal-setting">{t("calendar.permission")}
        <SelectControl aria-label={t("calendar.permission")} disabled={busy} value={level} onChange={change => setLevel(change.target.value as AccessLevel)}>{options}</SelectControl>
      </label>
      <div className="dialog-actions">
        <button type="button" className="sh-text" disabled={busy} onClick={() => setPicked(undefined)}>{t("calendar.cancel")}</button>
        <button type="button" className="sh-filled" disabled={busy} onClick={add}>{t("calendar.share")}</button>
      </div>
    </> : <>
      <div className="sh-field" ref={picker}>
        <PeoplePicker label={t("calendar.addPeople")} placeholder={t("calendar.addPeopleOrGroups")} disabled={!list || busy}
          sources={["directory", "group"]} kinds={["person", "group"]} showSourceBadge={false} searchOnFocus={false} exclude={ids} additional={additional} value={query} onValueChange={setQuery}
          onPick={entry => {
            const kind = additional.includes(entry) ? TARGET_AUDIENCE_SUBJECT : entry.kind === "person" ? "user" : "group";
            setLevel("freeBusy");
            setPicked({ entry, subject: { kind, id: entry.id } });
            setQuery("");
          }}/>
      </div>
      <h3>{t("workspace.share.peopleWithAccess")}</h3>
      <ul className="sh-people" aria-label={t("calendar.sharedWith")}>
        {list && <li>
          {identity(directory.find(person => person.id === list.owner.id) ?? { ...list.owner, kind: "person", name: list.owner.name ?? list.owner.id })}
          <span className="sh-fixed">{t("workspace.share.owner")}</span>
        </li>}
        {list?.entries.map(({ subject, name, level }) => {
          const entry = directory.find(person => person.id === subject.id) ?? { kind: subject.kind === "user" ? "person" : "group", id: subject.id, name: name ?? subject.id } as const;
          return <li key={`${subject.kind}:${subject.id}`}>
            {identity(entry)}
            <SelectControl className="sh-role" disabled={busy} aria-label={t("calendar.levelFor", { name: entry.name })} value={level}
              onChange={change => void act(async () => setList(await calendarApi.share(calendar.id, subject, change.target.value as AccessLevel)))}>{options}</SelectControl>
            <button type="button" className="cal-round small" disabled={busy} aria-label={t("calendar.stopSharing", { name: entry.name })}
              onClick={() => void act(async () => setList(await calendarApi.unshare(calendar.id, subject)))}><X size={16}/></button>
          </li>;
        })}
      </ul>
      <label className="cal-setting">{t("calendar.organizationAccess")}
        <SelectControl disabled={busy} value={current.organization} onChange={change => void act(async () => setCurrent(await calendarApi.updateCalendar({
          calendar: calendar.id, expectedVersion: current.version, organization: change.target.value as CalendarView["organization"],
        })))}>
          {(["none", "freeBusy", "read"] as const).map(entry => <option key={entry} value={entry}>{t(`calendar.organization.${entry}`)}</option>)}
        </SelectControl>
      </label>
      <div className="dialog-actions"><button type="button" className="sh-filled" onClick={onClose}>{t("calendar.done")}</button></div>
    </>}
  </Modal>;
}

export function NewCalendarDialog({ onClose, onMade }: { onClose: () => void; onMade: () => void }) {
  const t = useT();
  const heading = useId();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<CalendarKind>("personal");
  const [orgAccess, setOrgAccess] = useState<CalendarView["organization"]>("freeBusy");
  const [problem, setProblem] = useState<string>();
  const submit = async (formEvent: FormEvent) => {
    formEvent.preventDefault();
    try {
      await calendarApi.createCalendar({
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        kind,
        organization: orgAccess,
      });
      onMade();
    } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
  };
  return <Modal className="cal-new-calendar" labelledBy={heading} onClose={onClose}>
    <form onSubmit={(formEvent) => void submit(formEvent)}>
      <h2 id={heading}>{t("calendar.createCalendar")}</h2>
      <div className="cal-bp34-body">
        <label className="cal-field">
          <span>{t("calendar.calendarName")}</span>
          <input aria-label={t("calendar.calendarName")} placeholder={t("calendar.calendarName")} value={name} required onChange={(change) => setName(change.target.value)}/>
        </label>
        <label className="cal-field">
          <span>{t("calendar.team.calendarKind")}</span>
          <SelectControl aria-label={t("calendar.team.calendarKind")} value={kind} onChange={(e) => {
            const next = e.target.value as CalendarKind;
            setKind(next);
            if (next === "team") setOrgAccess("read");
          }}>
            <option value="personal">{t("calendar.team.kind.personal")}</option>
            <option value="team">{t("calendar.team.kind.team")}</option>
          </SelectControl>
        </label>
        <label className="cal-field">
          <span>{t("calendar.organizationAccess")}</span>
          <SelectControl aria-label={t("calendar.organizationAccess")} value={orgAccess} onChange={(e) => setOrgAccess(e.target.value as CalendarView["organization"])}>
            {(["none", "freeBusy", "read"] as const).map((entry) => <option key={entry} value={entry}>{t(`calendar.organization.${entry}`)}</option>)}
          </SelectControl>
        </label>
        <label className="cal-field">
          <span>{t("calendar.addDescription")}</span>
          <input aria-label={t("calendar.addDescription")} placeholder={t("calendar.addDescription")} value={description} onChange={(e) => setDescription(e.target.value)}/>
        </label>
      </div>
      {problem && <p className="cal-problem" role="alert">{problem}</p>}
      <div className="cal-dialog-actions">
        <button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.cancel")}</button>
        <button type="submit" className="cal-filled" disabled={!name.trim()}>{t("calendar.createCalendarButton")}</button>
      </div>
    </form>
  </Modal>;
}
