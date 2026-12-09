import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { appointmentMeetingType } from "@open-workspace/calendar-contracts/booking";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { Modal } from "@open-workspace/client-core/shell";
import { AlignLeft, Bell, Building, CalendarDays, Lock, Mail, Monitor, Paperclip, Pencil, Repeat, Trash2, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import { MEETING_CODE } from "@open-workspace/core/meeting-code";
import type { TimeZoneId } from "@open-workspace/core/localization";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import { calendarApi, members, shareAudiences, shareGroups, type AccessLevel, type AccessList, type CalendarKind, type CalendarView, type EventView, type Member, type Occurrence, type Response, type Scope, type ShareAudience, type ShareGroup } from "./api";
import { ReminderField, ScopeDialog } from "./EventDialog";
import { ownTimeText, whenText } from "./format";
import { anchoredPopoverPosition, type AnchorRect } from "./layout";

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

function MeetingAttachment({ id }: { id: string }) {
  const t = useT();
  const [code, setCode] = useState<string | null>();
  useEffect(() => {
    let active = true;
    // The attachment identifies a native meeting. Its permitted room is resolved by Meet itself.
    void callCapability<{ meeting: { code: string } }>("meet.meeting.get", { meeting: id }).then(({ meeting }) => {
      if (active) setCode(MEETING_CODE.test(meeting.code) ? meeting.code : null);
    }, () => { if (active) setCode(null); });
    return () => { active = false; };
  }, [id]);
  return code ? <div className="cal-meet-detail">
    <a className="cal-meet-join" href={`#/meet/${code}`}>{t("calendar.openMeeting")}</a>
    <span className="cal-muted">{code}</span>
  </div>
    : <span>{t(code === undefined ? "calendar.meetingLoading" : "calendar.meetingUnavailable")}</span>;
}

function PersonalBrief({ occurrence }: { occurrence: Occurrence }) {
  const t = useT();
  const { event, recurrenceId, start } = occurrence;
  const [file, setFile] = useState<string>();
  useEffect(() => {
    let active = true;
    void callCapability<{ file?: string }>("copilot.meetingprep.get", { event, recurrenceId, start })
      .then(answer => { if (active) setFile(answer.file); }, () => {});
    return () => { active = false; };
  }, [event, recurrenceId, start]);
  return file ? <div className="cal-details-row"><Paperclip size={20} aria-hidden/>
    <a href={`#/file/${encodeURIComponent(file)}`}>{t("calendar.privateMeetingBrief")}</a></div> : null;
}

export function EventDetails({ occurrence, anchor, highlighted, calendars, zone, onClose, onEdit, onDeleted }: {
  occurrence: Occurrence; anchor?: AnchorRect; highlighted?: boolean; calendars: CalendarView[]; zone: TimeZoneId; onClose: () => void; onEdit: (event: EventView) => void; onDeleted: (message: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const [event, setEvent] = useState<EventView>();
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
    if (!floating || !anchor) { setPos(undefined); return; }
    const height = popoverRef.current?.offsetHeight || 340;
    setPos(anchoredPopoverPosition(anchor, 496, height, { width: window.innerWidth, height: window.innerHeight }));
  }, [floating, anchor, event?.id, response, asking, answering]);
  useEffect(() => {
    if (!floating) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (asking || answering) return;
      if (popoverRef.current?.contains(ev.target as Node)) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (asking || answering) return;
      if (ev.key === "Escape" && !composing(ev)) { ev.preventDefault(); onClose(); }
    };
    const timer = window.setTimeout(() => document.addEventListener("pointerdown", onPointerDown), 0);
    window.addEventListener("keydown", onKey);
    return () => { window.clearTimeout(timer); document.removeEventListener("pointerdown", onPointerDown); window.removeEventListener("keydown", onKey); };
  }, [floating, asking, answering, onClose]);
  useEffect(() => {
    void calendarApi.event(occurrence.event).then((loaded) => {
      setEvent(loaded);
      const mine = loaded.responses?.find((entry) => entry.person === me && (entry.recurrenceId === occurrence.recurrenceId || !entry.recurrenceId));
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
  const alone = event?.occurrences?.find((entry) => entry.recurrenceId === occurrence.recurrenceId)?.attendees ?? [];
  const guests = event ? [...event.attendees, ...alone.filter((person) => !event.attendees.some((other) => other.id === person.id))] : [];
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
    ?? event?.responses?.find((entry) => entry.person === personId && !entry.recurrenceId);
  const body = <div data-anchor-highlight={highlighted ? "true" : undefined} data-event-id={occurrence.event} data-calendar-id={occurrence.calendar} data-occurrence-start={occurrence.start}>
    <div className="cal-details-actions">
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
    {event?.reminderMinutes !== undefined && !occurrence.hidden && <PersonalReminder key={event.id} event={event} saved={reminderMinutes => setEvent({ ...event, reminderMinutes })}/>}
    {!occurrence.hidden && <PersonalBrief key={occurrence.id} occurrence={occurrence}/>}
    {event && event.attachments.filter((item) => item.type === appointmentMeetingType).map((item) => <div key={item.id} className="cal-details-row">
      <Video size={20} aria-hidden/><MeetingAttachment id={item.id}/>
    </div>)}
    {event?.location && <div className="cal-details-row"><Building size={20} aria-hidden/><span>{event.location}</span></div>}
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
    {event?.description && <div className="cal-details-row"><AlignLeft size={20} aria-hidden/><span className="cal-pre">{event.description}</span></div>}
    {guests.length > 0 && <div className="cal-details-row"><Users size={20} aria-hidden/>
      <div><span>{t("calendar.guestCount", { count: guests.length })}</span>
        <ul aria-label={t("calendar.guests")}>{guests.map((person) => {
          const rsvp = responseOf(person.id);
          return <li key={person.id} className="cal-guest-item">
            <span>{person.name ?? person.id}</span>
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
          <button type="submit" className="cal-filled" disabled={savingUpdate}>{t("calendar.agent.saveUpdate")}</button>
        </div>
      </form>}
    </div>}
    {problem && <p className="cal-problem" role="alert">{problem}</p>}
    {answering && <ScopeDialog title={t("calendar.respondRecurring")} choices={["this", "all"]} onClose={() => setAnswering(undefined)}
      onChoose={(scope) => { const choice = answering; setAnswering(undefined); void respond(choice, scope, choice === "agent" ? updateText : undefined); }}/>}
    {asking && <ScopeDialog title={t("calendar.deleteRecurring")} onClose={() => setAsking(false)} onChoose={(scope) => { setAsking(false); void remove(scope); }}/>}
  </div>;
  const detailsClass = highlighted ? "cal-details cal-anchor-detail" : "cal-details";
  if (floating) {
    const place = pos ?? (anchor
      ? anchoredPopoverPosition(anchor, 496, 340, { width: window.innerWidth, height: window.innerHeight })
      : { left: 16, top: 80 });
    return <div ref={popoverRef} role="dialog" aria-labelledby={heading} className={`cal-floating-popover ${detailsClass}`}
      style={{ left: place.left, top: place.top }}>
      {body}
    </div>;
  }
  return <Modal className={detailsClass} labelledBy={heading} onClose={onClose}>{body}</Modal>;
}

const levels: AccessLevel[] = ["freeBusy", "read", "write", "manage"];

/** A calendar's settings and sharing: what the organization sees of it, and whom it is shared with at which level. */
export function SharingDialog({ calendar, onClose, onChanged }: { calendar: CalendarView; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const heading = useId();
  const [list, setList] = useState<AccessList>();
  const [current, setCurrent] = useState(calendar);
  const [directory, setDirectory] = useState<Member[]>([]);
  const [groupsList, setGroupsList] = useState<ShareGroup[]>([]);
  const [audiencesList, setAudiencesList] = useState<ShareAudience[]>([]);
  const [person, setPerson] = useState("");
  const [level, setLevel] = useState<AccessLevel>("freeBusy");
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    void calendarApi.access(calendar.id).then(setList, (failure: Error) => setProblem(failure.message));
    void members().then(setDirectory);
    void shareGroups().then(setGroupsList);
    void shareAudiences().then(setAudiencesList);
  }, [calendar.id]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined);
    try { await work(); onChanged(); } catch (failure) { setProblem(failure instanceof Error ? failure.message : String(failure)); }
  };
  const add = (formEvent: FormEvent) => {
    formEvent.preventDefault();
    const text = person.trim().toLowerCase();
    const foundPerson = directory.find((member) => member.name.toLowerCase() === text || member.email?.toLowerCase() === text || member.userId.toLowerCase() === text);
    if (foundPerson) {
      void act(async () => { setList(await calendarApi.share(calendar.id, { kind: "user", id: foundPerson.userId }, level)); setPerson(""); });
      return;
    }
    const foundGroup = groupsList.find((g) => g.name.toLowerCase() === text || g.email?.toLowerCase() === text || g.id.toLowerCase() === text);
    if (foundGroup) {
      void act(async () => { setList(await calendarApi.share(calendar.id, { kind: "group", id: foundGroup.id }, level)); setPerson(""); });
      return;
    }
    const foundAudience = audiencesList.find((a) => a.name.toLowerCase() === text || a.id.toLowerCase() === text);
    if (foundAudience) {
      void act(async () => { setList(await calendarApi.share(calendar.id, { kind: TARGET_AUDIENCE_SUBJECT, id: foundAudience.id }, level)); setPerson(""); });
      return;
    }
    setProblem(t("calendar.noSuchPerson"));
  };
  const labelOf = (entry: AccessList["entries"][number]) => {
    if (entry.subject.kind === "group") {
      const grp = groupsList.find((g) => g.id === entry.subject.id);
      return `${grp?.name ?? entry.name ?? entry.subject.id} (${t("calendar.team.groupTag")})`;
    }
    if (entry.subject.kind === TARGET_AUDIENCE_SUBJECT) {
      const aud = audiencesList.find((a) => a.id === entry.subject.id);
      return aud?.name ?? entry.name ?? entry.subject.id;
    }
    return entry.name ?? entry.subject.id;
  };
  return <Modal className="cal-sharing" labelledBy={heading} onClose={onClose}>
    <h2 id={heading}>{t("calendar.sharingOf", { name: calendar.name })}</h2>
    <label className="cal-setting">{t("calendar.organizationAccess")}
      <select value={current.organization} onChange={(change) => void act(async () => setCurrent(await calendarApi.updateCalendar({
        calendar: calendar.id, expectedVersion: current.version, organization: change.target.value as CalendarView["organization"],
      })))}>
        {(["none", "freeBusy", "read"] as const).map((entry) => <option key={entry} value={entry}>{t(`calendar.organization.${entry}`)}</option>)}
      </select>
    </label>
    <h3>{t("calendar.sharedWith")}</h3>
    <ul className="cal-shared" aria-label={t("calendar.sharedWith")}>
      {list?.entries.map((entry) => <li key={`${entry.subject.kind}:${entry.subject.id}`}>
        <span>{labelOf(entry)}</span>
        <select aria-label={t("calendar.levelFor", { name: labelOf(entry) })} value={entry.level}
          onChange={(change) => void act(async () => setList(await calendarApi.share(calendar.id, entry.subject, change.target.value as AccessLevel)))}>
          {levels.map((choice) => <option key={choice} value={choice}>{t(`calendar.level.${choice}`)}</option>)}
        </select>
        <button type="button" className="cal-round small" aria-label={t("calendar.stopSharing", { name: labelOf(entry) })}
          onClick={() => void act(async () => setList(await calendarApi.unshare(calendar.id, entry.subject)))}><X size={16}/></button>
      </li>)}
    </ul>
    <form className="cal-share-add" onSubmit={add}>
      <input list={`${heading}-people`} aria-label={t("calendar.addPeople")} placeholder={t("calendar.addPeopleOrGroups")} value={person} onChange={(change) => setPerson(change.target.value)}/>
      <datalist id={`${heading}-people`}>
        {directory.map((member) => <option key={`u:${member.userId}`} value={member.name}>{member.email}</option>)}
        {groupsList.map((g) => <option key={`g:${g.id}`} value={g.name}>{g.email ?? t("calendar.team.groupTag")}</option>)}
        {audiencesList.map((a) => <option key={`a:${a.id}`} value={a.name}>{a.description}</option>)}
      </datalist>
      <select aria-label={t("calendar.permission")} value={level} onChange={(change) => setLevel(change.target.value as AccessLevel)}>
        {levels.map((choice) => <option key={choice} value={choice}>{t(`calendar.level.${choice}`)}</option>)}
      </select>
      <button type="submit" className="cal-filled">{t("calendar.share")}</button>
    </form>
    {problem && <p className="cal-problem" role="alert">{problem}</p>}
    <div className="cal-dialog-actions"><button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.done")}</button></div>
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
          <select aria-label={t("calendar.team.calendarKind")} value={kind} onChange={(e) => {
            const next = e.target.value as CalendarKind;
            setKind(next);
            if (next === "team") setOrgAccess("read");
          }}>
            <option value="personal">{t("calendar.team.kind.personal")}</option>
            <option value="team">{t("calendar.team.kind.team")}</option>
          </select>
        </label>
        <label className="cal-field">
          <span>{t("calendar.organizationAccess")}</span>
          <select aria-label={t("calendar.organizationAccess")} value={orgAccess} onChange={(e) => setOrgAccess(e.target.value as CalendarView["organization"])}>
            {(["none", "freeBusy", "read"] as const).map((entry) => <option key={entry} value={entry}>{t(`calendar.organization.${entry}`)}</option>)}
          </select>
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
