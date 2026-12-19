import { GuestList, InviteGroup } from "./EventFields";
import { scheduleProjectId } from "@open-workspace/core/projects";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import type { GuestPermissions } from "@open-workspace/calendar-contracts/event";
import { DescriptionEditor } from "./BookingDescription";
import { EventAvailability } from "./EventAvailability";
import { AttachmentField, EventSettings, eventTimeZones, type EventServices, type EventFiles, type EventOptions } from "./EventFields";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { ScheduleHistory } from "./ScheduleHistory";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { appointmentMeetingType, descriptionText, type DescriptionLine } from "@open-workspace/calendar-contracts/booking";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { inspectPerson } from "@open-workspace/client-core/people/PersonCard";
import { PeopleList, usePeopleSearch, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Modal } from "@open-workspace/client-core/shell";
import { AlignLeft, Building, Clock3, Globe, Monitor, Repeat, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { DstPolicy, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { MEETING_CODE } from "@open-workspace/core/meeting-code";
import { addDays, createTimeService, dateOf, icalendarDstPolicy, timeOf } from "@open-workspace/intl/time";
import { CalendarRefusal, calendarApi, type AiScheduleSuggestion, type CalendarExternalAccountView, type CalendarView, type EventKind, type EventView, type Occurrence, type ResourceView, type Scope, type TimeInput } from "./api";
import type { SchedulingAnswer } from "@open-workspace/calendar-contracts/scheduling";
import { AiScheduleAssistant } from "./AiScheduleAssistant";
import { SchedulingSuggestion } from "./SchedulingSuggestion";
import { formatRecurrence } from "@open-workspace/intl/recurrence";
import { createEventMeeting } from "./event-meeting";
import { editableRepeat, repeatChoices, type AnchorRect } from "./layout";

/*
 * Quick-create opens this editor full screen. Direct creation and editing use the same fields in a dialog.
 * When the clocks skip or repeat the start, the server's reason is shown
 * with the choices it gives, and the event is saved only once the person has chosen (GLB-030).
 */

export interface Draft {
  addMeeting?: boolean;
  timeZone?: TimeZoneId;
  options?: EventOptions;
  files?: EventFiles;
  autoDecline?: boolean;
  date: PlainDate;
  endDate?: PlainDate;
  minutes?: number;
  endMinutes?: number;
  allDay?: boolean;
  title?: string;
  location?: string;
  description?: string;
  eventKind?: EventKind;
  calendar?: string;
  recurrence?: string | null;
  attendees?: { id: string; name?: string }[];
  anchor?: AnchorRect;
}

/** Which occurrences a change or a deletion of a repeating event applies to, as Google Calendar asks. */
export function ScopeDialog({ title, onChoose, onClose, choices = ["this", "following", "all"] }: { title: string; onChoose: (scope: Scope) => void; onClose: () => void; choices?: Scope[] }) {
  const t = useT();
  const heading = useId();
  const [scope, setScope] = useState<Scope>(choices[0]);
  return <Modal className="cal-scope" labelledBy={heading} onClose={onClose}>
    <h2 id={heading}>{title}</h2>
    <div role="radiogroup" aria-labelledby={heading} className="cal-scope-choices">
      {choices.map((choice) => <label key={choice}>
        <input type="radio" name="scope" checked={scope === choice} onChange={() => setScope(choice)}/> {t(`calendar.scope.${choice}`)}
      </label>)}
    </div>
    <div className="cal-dialog-actions">
      <button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.cancel")}</button>
      <button type="button" className="cal-filled" onClick={() => onChoose(scope)}>{t("calendar.ok")}</button>
    </div>
  </Modal>;
}

const pad = (value: number) => String(value).padStart(2, "0");
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;

const wallClock = createTimeService();
const minuteOf = (clockTime: string) => Number(clockTime.slice(0, 2)) * 60 + Number(clockTime.slice(3, 5));

export function EventDialog({ people, attachMeet, services, me, draft, fullscreen = false, event, occurrence, calendars, zone, onClose, onSaved }: {
  attachMeet?: boolean;
  people?: { id: string; name: string }[];
  services: EventServices;
  me: string; draft?: Draft; fullscreen?: boolean; event?: EventView; occurrence?: Occurrence; calendars: CalendarView[]; zone: TimeZoneId;
  onClose: () => void; onSaved: (message: string, created?: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const titleField = useRef<HTMLInputElement>(null);
  const writable = calendars.filter((calendar) => calendar.access === "write" || calendar.access === "manage");
  const { meetAvailable, canAddMeet, canSuggest } = services;
  const defaultConferencing = !event && canAddMeet && calendars.some((entry) => entry.defaultConferencing);
  const initialMeeting = event?.attachments.find((item) => item.type === appointmentMeetingType);
  const initialAttachments = useMemo(
    () => (event?.attachments ?? []).filter((item) => item.type !== appointmentMeetingType),
    [event?.attachments],
  );
  const [files, setFiles] = useState<EventFiles>(draft?.files ?? { attachments: initialAttachments, names: {} });
  const otherAttachments = files.attachments;
  const [finding, setFinding] = useState(false);
  const [suggestionsOpen, setSuggestions] = useState(false);
  const suggestions = canSuggest && suggestionsOpen;
  const filesChanged = JSON.stringify(otherAttachments) !== JSON.stringify(initialAttachments);
  // A timed event is edited on its own zone's wall clock, the one it is kept in.
  // An occurrence of a series is shown at its own time; what the series is changed to is worked out when it is saved.
  const time = occurrence?.time ?? event?.time;
  const startMinutes = draft?.minutes ?? 9 * 60;
  const endMinutes = draft?.endMinutes ?? Math.min(startMinutes + 60, 24 * 60 - 1);
  const [title, setTitle] = useState(event?.title ?? draft?.title ?? "");
  const [allDay, setAllDay] = useState(time ? time.kind === "allDay" : Boolean(draft?.allDay));
  const [startDate, setStartDate] = useState<string>(time ? (time.kind === "allDay" ? time.start : dateOf(time.start.replace(/Z$/, "").replace(/\.\d+$/, ""))) : draft!.date);
  const [endDate, setEndDate] = useState<string>(time ? (time.kind === "allDay" ? addDays(time.end, -1) : dateOf(time.end.replace(/Z$/, "").replace(/\.\d+$/, ""))) : (draft!.endDate ?? draft!.date));
  const [startTime, setStartTime] = useState(time && time.kind !== "allDay" ? timeOf(time.start.replace(/Z$/, "").replace(/\.\d+$/, "")).slice(0, 5) : clock(startMinutes));
  const [endTime, setEndTime] = useState(time && time.kind !== "allDay" ? timeOf(time.end.replace(/Z$/, "").replace(/\.\d+$/, "")).slice(0, 5) : clock(Math.min(endMinutes, 24 * 60 - 1)));
  const [timeZone, setTimeZone] = useState<TimeZoneId>(time?.kind === "zoned" ? time.timeZone : draft?.timeZone ?? zone);
  const [rule, setRule] = useState<string | null>(event?.recurrence ?? draft?.recurrence ?? null);
  const [interval, setIntervalText] = useState(() => String(editableRepeat(event?.recurrence ?? draft?.recurrence ?? null)?.parsed.interval ?? 1));
  const [options, setOptions] = useState<EventOptions>(draft?.options ?? {
    busy: event?.busy, visibility: event?.visibility, color: event?.color, reminderMinutes: event?.reminderMinutes,
  });
  const { busy, visibility = "default", reminderMinutes: reminder = null, color } = options;
  const [location, setLocation] = useState(event?.location ?? draft?.location ?? "");
  const [description, setDescription] = useState(event?.description ?? draft?.description ?? "");
  // An occurrence's guests are the event's and those invited to that occurrence alone (G7).
  const exception = event?.occurrences?.find((entry) => entry.recurrenceId === occurrence?.recurrenceId);
  const alone = exception?.attendees ?? [];
  const [guests, setGuests] = useState<{ id: string; name?: string }[]>([...event?.attendees.filter(entry => !exception?.excluded?.includes(entry.id)) ?? [], ...alone, ...(event ? [] : draft?.attendees ?? [])]);
  const [permissions, setPermissions] = useState<GuestPermissions>(event?.guestPermissions ?? { modify: false, invite: fullscreen && !event, seeList: true });
  const permissionsChanged = permissions.modify !== (event?.guestPermissions?.modify ?? false)
    || permissions.invite !== (event?.guestPermissions?.invite ?? false) || permissions.seeList !== (event?.guestPermissions?.seeList ?? true);
  const [declineMessage, setDeclineMessage] = useState(event?.declineMessage ?? "");
  const [guest, setGuest] = useState("");
  const [guestOpen, setGuestOpen] = useState(false);
  const [guestActive, setGuestActive] = useState(0);
  const [pendingGuest, setPendingGuest] = useState(false);
  const [calendar, setCalendar] = useState(event?.calendar ?? draft?.calendar ?? writable.find((entry) => entry.primary)?.id ?? writable[0]?.id ?? "");
  const guestSearch = usePeopleSearch((guestOpen || pendingGuest) && guest.trim() ? guest.trim() : undefined, {
    sources: ["directory", "contact", "other", "external", "label", ...(calendar.startsWith("google-") ? [] : ["group" as const])], resolveContacts: true,
  });
  const guestResults = guestSearch.results;
  const [lines, setLines] = useState<DescriptionLine[] | undefined>(event?.descriptionLines);
  const [eventKind, setEventKind] = useState<EventKind>(event?.eventKind ?? draft?.eventKind ?? "default");
  const [autoDecline, setAutoDecline] = useState<boolean>(event?.autoDecline ?? draft?.autoDecline ?? true);
  const [selectedResources, setSelectedResources] = useState<string[]>(() => (event?.resources ?? []).map((r) => r.id));
  const [availableResources, setAvailableResources] = useState<ResourceView[]>([]);
  const [resourceChoice, setResourceChoice] = useState("");
  const [writableExternalAccounts, setWritableExternalAccounts] = useState<CalendarExternalAccountView[]>([]);
  const [writeToExternal, setWriteToExternal] = useState(false);
  const [showAi, setShowAi] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [choices, setChoices] = useState<{ kind: "skipped" | "repeated"; options: string[] }>();
  const [choice, setChoice] = useState<string>();
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [meetingState, setMeetingState] = useState<"none" | "pending" | "attached">(initialMeeting ? "attached" : attachMeet || draft?.addMeeting ? "pending" : "none");
  const meetingDismissed = useRef(draft?.addMeeting === false);
  const [meetingCode, setMeetingCode] = useState<string | null>();
  const createdMeeting = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (event) return;
    let active = true;
    void calendarApi.externalAccounts().then(
      (list) => { if (active) setWritableExternalAccounts(list.filter((acct) => acct.canWrite)); },
      () => { if (active) setWritableExternalAccounts([]); },
    );
    return () => { active = false; };
  }, [event]);
  useEffect(() => {
    let active = true;
    const rangeParams: { from?: string; to?: string; excludeEventId?: string } = { ...(event ? { excludeEventId: event.id } : {}) };
    if (!allDay && startDate && endDate && startTime && endTime && timeZone) {
      try {
        const s = wallClock.toInstant(`${startDate}T${startTime}`, timeZone, icalendarDstPolicy).instant;
        const e = wallClock.toInstant(`${endDate}T${endTime}`, timeZone, icalendarDstPolicy).instant;
        if (s && e && e > s) { rangeParams.from = s; rangeParams.to = e; }
      } catch { /* ignore intermediate typing state */ }
    }
    void calendarApi.resources(rangeParams).then((found) => { if (active) setAvailableResources(found); }, () => { if (active) setAvailableResources([]); });
    return () => { active = false; };
  }, [allDay, startDate, endDate, startTime, endTime, timeZone, event]);
  useEffect(() => setGuestActive(0), [guestResults]);
  // Apply the organization's default conferencing policy once guests are added to a new event, unless the person removed it.
  useEffect(() => {
    if (defaultConferencing && guests.length > 0 && meetingState === "none" && !meetingDismissed.current) {
      setMeetingState("pending");
    }
  }, [defaultConferencing, guests.length, meetingState]);
  useEffect(() => {
    if (meetingState !== "attached" || !initialMeeting?.id || !meetAvailable) { setMeetingCode(undefined); return; }
    let active = true;
    void callCapability<{ meeting: { code: string } }>("meet.meeting.get", { meeting: initialMeeting.id }).then(({ meeting }) => {
      if (active) setMeetingCode(MEETING_CODE.test(meeting.code) ? meeting.code : null);
    }, () => { if (active) setMeetingCode(null); });
    return () => { active = false; };
  }, [meetingState, initialMeeting?.id, meetAvailable]);
  const zones = useMemo(() => eventTimeZones(zone), [zone]);
  const repeats = startDate ? repeatChoices(startDate as PlainDate, !allDay) : [];
  const repeating = editableRepeat(rule);
  const known = repeats.find((entry) => entry.rule === (repeating?.base ?? rule));

  const [applied, setApplied] = useState<{ exact: Extract<SchedulingAnswer, { state: "suggested" }>; start: string; end: string; zone: string }>();
  const duration = minuteOf(endTime) - minuteOf(startTime);
  const suggest = !event && !allDay && !rule && startDate === endDate && duration > 0 && guests.length === 1 && guests[0].id !== me && !guests[0].id.startsWith("google-guest:")
    && writable.some(entry => entry.id === calendar && entry.primary && entry.owner.id === me);
  function applyTime(exact: Extract<SchedulingAnswer, { state: "suggested" }>) {
    const start = wallClock.toLocal(exact.start, timeZone).slice(0, 16), end = wallClock.toLocal(exact.end, timeZone).slice(0, 16);
    setStartDate(start.slice(0, 10)); setEndDate(end.slice(0, 10));
    setStartTime(start.slice(11)); setEndTime(end.slice(11));
    setApplied({ exact, start, end, zone: timeZone });
    setChoices(undefined); setChoice(undefined);
  }
  function applyAiSlot(suggestion: AiScheduleSuggestion, draftTitle?: string) {
    applyTime({ state: "suggested", start: suggestion.start, end: suggestion.end });
    if (draftTitle && !title.trim()) setTitle(draftTitle);
    if (suggestion.room && !selectedResources.includes(suggestion.room.id)) {
      setSelectedResources([...selectedResources, suggestion.room.id]);
    }
  }
  const snapshot = () => JSON.stringify([allDay, startDate, endDate, startTime, endTime, timeZone]);
  const initial = useRef(snapshot());
  const content = JSON.stringify([title, rule, description, lines, color, permissions, declineMessage, location, calendar, guests, visibility, busy, meetingState, otherAttachments, eventKind, autoDecline, selectedResources]);
  const initialContent = useRef(content);
  const meetingChanged = initialMeeting ? meetingState !== "attached" : meetingState !== "none";
  const kindChanged = eventKind !== (event?.eventKind ?? "default") || (eventKind !== "default" && autoDecline !== (event?.autoDecline ?? true));
  const resourcesChanged = (event?.resources ?? []).map((r) => r.id).sort().join(",") !== [...selectedResources].sort().join(",");
  const onlyReminder = event && reminder !== (event.reminderMinutes ?? null) && initialContent.current === content && initial.current === snapshot() && !choice;
  const timeInput = (): TimeInput => {
    if (allDay) return { kind: "allDay", start: startDate, end: addDays(endDate < startDate ? startDate : endDate, 1) };
    if (!rule && applied && applied.zone === timeZone && applied.start === `${startDate}T${startTime}` && applied.end === `${endDate}T${endTime}`
      && (wallClock.resolve(applied.start, timeZone).kind === "repeated" || wallClock.resolve(applied.end, timeZone).kind === "repeated")) {
      return { kind: "instant", start: applied.exact.start, end: applied.exact.end };
    }
    const dst: DstPolicy | undefined = choices && choice
      ? { skipped: choices.kind === "skipped" ? choice as DstPolicy["skipped"] : "shiftForward", repeated: choices.kind === "repeated" ? choice as DstPolicy["repeated"] : "earlier" }
      : time?.kind === "zoned" ? time.dst : undefined;
    return { kind: "zoned", start: `${startDate}T${startTime}`, end: `${endDate}T${endTime}`, timeZone, ...(dst ? { dst } : {}) };
  };
  // Those invited to this occurrence alone stay so when every occurrence is changed: only someone added now joins them all.
  const details = () => ({
    ...(permissionsChanged && !calendar.startsWith("google-") && { guestPermissions: permissions }),
    ...(eventKind !== "default" && declineMessage !== (event?.declineMessage ?? "") && { declineMessage }),
    ...(color !== event?.color && { color: color ?? null }),
    ...(lines && { descriptionLines: lines }),
    title: title.trim(), description, location, attendees: [...new Set([...guests.map((entry) => entry.id).filter((id) => !alone.some((entry) => entry.id === id)), ...exception?.excluded ?? []])], visibility,
    ...(busy !== undefined ? { busy } : {}),
    ...(eventKind !== "default" ? { eventKind, autoDecline } : event?.eventKind ? { eventKind: "default" as const } : {}),
    ...(selectedResources.length > 0 || event?.resources?.length ? { resources: selectedResources } : {}),
  });
  /** For every occurrence: new clock times keep the series' first day; new dates or all day move the series there. */
  const seriesTime = (): TimeInput => {
    const changed = timeInput();
    const first = event?.time;
    const [wasAllDay, wasStart, wasEnd] = JSON.parse(initial.current) as [boolean, string, string];
    if (!first || first.kind === "allDay" || !occurrence || allDay !== wasAllDay || startDate !== wasStart || endDate !== wasEnd || changed.kind !== "zoned") return changed;
    const day = dateOf(first.start.replace(/Z$/, "").replace(/\.\d+$/, ""));
    const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000);
    return { ...changed, start: `${day}T${startTime}`, end: `${addDays(day, days)}T${endTime}` };
  };
  async function resolveAttachments(ti: TimeInput, scope?: Scope): Promise<{ type: string; id: string }[] | undefined> {
    if (scope === "this") return undefined;
    if (meetingState === "pending" && canAddMeet) {
      // Avoid creating an orphan Meet meeting when the chosen zoned start still awaits a DST choice.
      if (ti.kind === "zoned" && !ti.dst && ti.timeZone && wallClock.resolve(ti.start, ti.timeZone).kind !== "exact") return undefined;
      let meetingId = createdMeeting.current;
      if (!meetingId) {
        const invitees = guests.map((entry) => entry.id).filter((id) => id !== me && !id.startsWith("google-guest:"));
        meetingId = await createEventMeeting(ti, allDay ? zone : timeZone, title, rule, invitees);
        createdMeeting.current = meetingId;
      }
      return [...otherAttachments, { type: appointmentMeetingType, id: meetingId }];
    }
    if (meetingState === "none" && initialMeeting) return otherAttachments;
    if (filesChanged) return initialMeeting ? [...otherAttachments, initialMeeting] : otherAttachments;
    return undefined;
  }
  async function save(scope?: Scope) {
    setSaving(true);
    setProblem(undefined);
    try {
      const touched = snapshot() !== initial.current || Boolean(choice);
      if (!event) {
        const ti = timeInput();
        const attachments = await resolveAttachments(ti);
        const created = await calendarApi.create({ ...details(), ...(attachments ? { attachments } : {}), ...(reminder !== null && { reminderMinutes: reminder }), ...(writeToExternal && writableExternalAccounts.length > 0 ? { writeToExternal: true, externalAccountId: writableExternalAccounts[0].id } : {}), time: ti, ...(calendar ? { calendar } : {}), ...(rule ? { recurrence: rule } : {}) });
        if (writeToExternal && !created.externalSync?.written) {
          onSaved(t("calendar.coex.savedLocally"), created.id);
          return;
        }
        onSaved(t("calendar.saved"), created.id);
        return;
      } else if (onlyReminder) {
        await calendarApi.reminder(event.id, reminder);
      } else {
        const base = { event: event.id, expectedVersion: event.version, ...(reminder !== (event.reminderMinutes ?? null) && { reminderMinutes: reminder }) };
        const moved = calendar && calendar !== event.calendar ? { calendar } : {};
        const rerule = rule !== (event.recurrence ?? null) ? { recurrence: rule } : {};
        // This event: its time where it was changed, and its guests, who are invited to it alone (G7).
        if (scope === "this") await calendarApi.update({ ...base, scope, recurrenceId: occurrence!.recurrenceId, attendees: guests.map((entry) => entry.id), ...(touched ? { time: timeInput() } : {}) });
        else if (scope === "following") {
          const ti = timeInput();
          const attachments = await resolveAttachments(ti, scope);
          await calendarApi.update({ ...base, scope, recurrenceId: occurrence!.recurrenceId, ...details(), ...(attachments ? { attachments } : {}), ...moved, ...rerule, ...(touched ? { time: ti } : {}) });
        } else {
          const ti = seriesTime();
          const attachments = await resolveAttachments(ti, scope);
          await calendarApi.update({ ...base, ...(event.recurrence ? { scope: "all" as const } : {}), ...details(), ...(attachments ? { attachments } : {}), ...moved, ...rerule, ...(touched ? { time: ti } : {}) });
        }
      }
      onSaved(t("calendar.saved"));
    } catch (failure) {
      if (failure instanceof CalendarRefusal && failure.detail?.choices && failure.detail.kind) {
        // The clocks skip or repeat the start: the reason, and the choices. Skipping the only start leaves nothing, so it is not offered.
        const options = failure.detail.choices.filter((option) => option !== "skip" || Boolean(rule));
        setChoices({ kind: failure.detail.kind, options });
        setChoice(options[0]);
      }
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally { setSaving(false); }
  }
  const submit = (formEvent: FormEvent) => {
    formEvent.preventDefault();
    if (event?.recurrence && occurrence && !onlyReminder) setAsking(true);
    else void save();
  };
  const addGuestEntry = (entry: PickerEntry) => {
    if (entry.kind === "label" && entry.memberUserIds?.length) {
      const additions = entry.memberUserIds
        .filter((uid) => !guests.some((g) => g.id === uid))
        .map(id => ({ id }));
      if (additions.length) setGuests([...guests, ...additions]);
    } else if (entry.source === "directory" || entry.kind === "group") {
      if (!guests.some((g) => g.id === entry.id)) setGuests([...guests, { id: entry.id, name: entry.name }]);
    } else {
      const matched = [entry.email, ...(entry.emails ?? [])]
        .map(email => email && guestSearch.members.get(email.trim().toLowerCase())).find(member => Boolean(member));
      if (matched && !guests.some(g => g.id === matched.id)) setGuests([...guests, { id: matched.id, name: matched.name }]);
      else if (!matched && entry.email && calendar.startsWith("google-")) addExternal(entry.email);
      else if (!matched) { setProblem(t("calendar.noSuchPerson")); return; }
    }
    setGuest("");
    setGuestOpen(false);
  };
  const addExternal = (email: string) => {
    const id = "google-guest:" + email;
    if (!guests.some(entry => entry.id === id)) setGuests([...guests, { id, name: email }]);
  };
  // Enter or blur may arrive before the directory reply. Only accept a single person implicitly. Expanding a label requires a pick.
  useEffect(() => {
    if (!pendingGuest || guestSearch.loading) return;
    setPendingGuest(false);
    const text = guest.trim().toLowerCase();
    const exact = guestResults.filter(entry => [entry.id, entry.name, entry.email].some(value => value?.toLowerCase() === text));
    if (exact.length === 1 && exact[0].kind === "person" && !guestSearch.more) addGuestEntry(exact[0]);
    else if (!guestSearch.failed && !exact.length && calendar.startsWith("google-") && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(text)) {
      addExternal(text);
      setGuest("");
      setGuestOpen(false);
    }
  }, [pendingGuest, guestSearch.loading]);

  const saveButton = <Button type="submit" variant="filled" className="cal-filled" disabled={saving || pendingGuest || !calendar}>{people && !event && guests.length ? t("calendar.project.send", { count: guests.length }) : t("calendar.save")}</Button>;
  return <Modal className={`cal-event-dialog cal-full-editor${fullscreen ? " cal-fullscreen" : ""}`} labelledBy={heading} onClose={onClose} focus={titleField}>
    <form onSubmit={submit}>
      <div className="cal-dialog-head">
        <h2 id={heading} className="cal-visually-hidden">{event ? t("calendar.editEvent") : t("calendar.newEvent")}</h2>
        <button type="button" className="cal-round" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button>
        <input ref={titleField} className="cal-title-field" aria-label={t("calendar.addTitle")} placeholder={t("calendar.addTitle")} value={title} onChange={(change) => setTitle(change.target.value)}/>
        {fullscreen && saveButton}
      </div>
      {!fullscreen && !people && <div className="cal-kind-tabs" role="radiogroup" aria-label={t("calendar.eventKind.label")}>
        {(["default", "focusTime", "outOfOffice"] as const).map((kind) => (
          <Button key={kind} role="radio" aria-checked={eventKind === kind}
            className={`cal-kind-tab ${eventKind === kind ? "chosen" : ""}`}
            onClick={() => { setEventKind(kind); if (kind === "outOfOffice") setAutoDecline(true); }}>
            {t(`calendar.eventKind.${kind}`)}
          </Button>
        ))}
      </div>}
      {eventKind !== "default" && (
        <div className="cal-kind-option">
          <label className="cal-check">
            <Checkbox checked={autoDecline} onChange={(e) => setAutoDecline(e.target.checked)}/>
            <span>{t("calendar.eventKind.autoDecline")}</span>
          </label>
          {autoDecline && <div className="cal-row"><input aria-label={t("calendar.declineNote")} placeholder={t("calendar.declineNote")}
            maxLength={500} value={declineMessage} onChange={e => setDeclineMessage(e.target.value)}/></div>}
        </div>
      )}
      <div className="cal-editor-when">
        <div className="cal-row"><Clock3 size={20} aria-hidden/>
          <div className="cal-fields">
            <input type="date" aria-label={t("calendar.startDate")} value={startDate} required
              onChange={(change) => { const next = change.target.value; if (endDate < next || endDate === startDate) setEndDate(next); setStartDate(next); }}/>
            {!allDay && <input type="time" aria-label={t("calendar.startTime")} value={startTime} required onChange={(change) => setStartTime(change.target.value)}/>}
            <span aria-hidden>–</span>
            {!allDay && <input type="time" aria-label={t("calendar.endTime")} value={endTime} required onChange={(change) => setEndTime(change.target.value)}/>}
            <input type="date" aria-label={t("calendar.endDate")} value={endDate} min={startDate} required onChange={(change) => setEndDate(change.target.value)}/>
          </div>
        </div>
        {!allDay && <div className="cal-row"><Globe size={20} aria-hidden/>
          <SelectControl aria-label={t("calendar.timeZone")} value={timeZone} onChange={(change) => setTimeZone(change.target.value)}>
            {(zones.includes(timeZone) ? zones : [timeZone, ...zones]).map((entry) => <option key={entry} value={entry}>{entry}</option>)}
          </SelectControl>
        </div>}
        {choices && <div className="cal-dst" role="group" aria-label={t("calendar.dstChoice")}>
          <p>{problem}</p>
          {choices.options.map((option) => <label key={option}>
            <input type="radio" name="dst" checked={choice === option} onChange={() => setChoice(option)}/> {t(`calendar.dst.${option}`)}
          </label>)}
        </div>}
        <div className="cal-row cal-repeat-row"><Repeat size={20} aria-hidden/><div className="cal-fields">
          <label className="cal-check"><Checkbox checked={allDay} onChange={change => {
            setAllDay(change.target.checked);
            if (change.target.checked && (repeating?.parsed.freq === "MINUTELY" || repeating?.parsed.freq === "HOURLY")) {
              setRule(null); setIntervalText("1");
            }
          }}/> {t("calendar.allDay")}</label>
          <SelectControl aria-label={t("calendar.repeat")} value={known ? known.id : "custom"}
            onChange={(change) => { setRule(repeats.find((entry) => entry.id === change.target.value)?.rule ?? null); setIntervalText("1"); }}>
            {repeats.map((entry) => <option key={entry.id} value={entry.id}>{t(`calendar.repeat.${entry.id}`, { day: new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(new Date(`${startDate}T12:00:00Z`)) })}</option>)}
            {!known && <option value="custom">{rule}</option>}
          </SelectControl>
          {repeating && <label className="cal-check">{t("calendar.repeatInterval")}
            <input type="number" min={1} max={100000} required value={interval} onChange={change => {
              setIntervalText(change.target.value);
              if (change.target.validity.valid) setRule(formatRecurrence({ ...repeating.parsed, interval: change.target.valueAsNumber }));
            }}/><span>{t("calendar.repeatUnit", { unit: repeating.parsed.freq, count: repeating.parsed.interval })}</span>
          </label>}
        </div></div>
      </div>
      <div className="cal-editor-columns">
        <div className="cal-editor-details">
          {fullscreen && <div className="cal-editor-tabs" role="tablist" aria-label={t("calendar.eventDetails")}>
            <Button role="tab" aria-selected={!finding} onClick={() => setFinding(false)}>{t("calendar.eventDetails")}</Button>
            <Button role="tab" aria-selected={finding} onClick={() => setFinding(true)}>{t("calendar.findTime")}</Button>
          </div>}
          {finding && startDate && endDate && <EventAvailability calendar={calendar} guests={guests} zone={timeZone}
            slot={{ date: startDate, endDate, startTime, endTime, allDay }} select={slot => {
              setStartDate(slot.date); setEndDate(slot.endDate); setStartTime(slot.startTime); setEndTime(slot.endTime);
              setAllDay(false); setChoices(undefined); setChoice(undefined);
            }}/>}
          <div hidden={finding}>
            {(meetingState === "attached" || canAddMeet) && <div className="cal-row"><Video size={20} aria-hidden/>
              <div className="cal-fields cal-meet-row">
                {meetingState === "none" && <Button variant="outlined" onClick={() => { meetingDismissed.current = false; setMeetingState("pending"); }}>{t("calendar.meet.add")}</Button>}
                {meetingState === "pending" && <div className="cal-meet-attached">
                  <span>{t("calendar.meet.pending")}</span>
                  <button type="button" className="cal-round small" aria-label={t("calendar.meet.remove")} title={t("calendar.meet.remove")} onClick={() => { meetingDismissed.current = true; setMeetingState("none"); }}><X size={16}/></button>
                </div>}
                {meetingState === "attached" && <div className="cal-meet-attached">
                  <div className="cal-meet-info">
                    <span>{t("calendar.meet.conferencing")}</span>
                    {meetingCode && <span className="cal-muted">{meetingCode}</span>}
                  </div>
                  <button type="button" className="cal-round small" aria-label={t("calendar.meet.remove")} title={t("calendar.meet.remove")} onClick={() => { meetingDismissed.current = true; setMeetingState("none"); }}><X size={16}/></button>
                </div>}
              </div>
            </div>}
            <div className="cal-row"><Building size={20} aria-hidden/>
              <input aria-label={t("calendar.addLocation")} placeholder={t("calendar.addLocation")} value={location} onChange={(change) => setLocation(change.target.value)}/>
            </div>
            <EventSettings calendars={writable} calendar={calendar} changeCalendar={setCalendar} locked={Boolean(!event && people || event && (occurrence?.recurring || scheduleProjectId(event.calendar)))}
              defaultBusy={!allDay || eventKind !== "default"} reminders={event ? event.reminderMinutes !== undefined : calendars.some(entry => entry.remindersAvailable)}
              options={options} change={setOptions}/>
            <ScheduleHistory changes={event?.scheduleChanges}/>
            <div className="cal-row"><AlignLeft size={20} aria-hidden/>
              <DescriptionEditor guests={guests.filter(guest => guest.id !== me && !guest.id.startsWith("google-guest:") && !guest.id.startsWith("group:"))} lines={lines} text={description} locked={saving} change={next => { setLines(next); setDescription(descriptionText(next)); }}/>
            </div>
            <AttachmentField services={services} value={files} change={setFiles} title={title}/>
            {!event && writableExternalAccounts.length > 0 && (
              <div className="cal-row"><Globe size={20} aria-hidden/>
                <label className="cal-coex-check">
                  <Checkbox checked={writeToExternal} onChange={(e) => setWriteToExternal(e.target.checked)}/>
                  <span>{t("calendar.coex.alsoWriteExternal", { label: writableExternalAccounts[0].externalAccountLabel })}</span>
                </label>
              </div>
            )}
          </div>
        </div>
        <div className="cal-editor-guests">
          {fullscreen && <div className="cal-editor-tabs" role="tablist" aria-label={t("calendar.guests")}>
            <Button role="tab" aria-selected={!suggestions} onClick={() => setSuggestions(false)}>{t("calendar.guests")}</Button>
            {canSuggest && <Button role="tab" aria-selected={suggestions} onClick={() => setSuggestions(true)}>{t("calendar.suggestedTimes")}</Button>}
          </div>}
          <div className="cal-row"><Users size={20} aria-hidden/>
            <div className="cal-fields cal-guests">
              <div className="pp-field" style={{ display: "block", minWidth: 0 }} onBlur={event => {
                if (event.currentTarget.contains(event.relatedTarget)) return;
                setGuestOpen(false);
                if (guest.trim() && !event.target.closest(".pc-holder")) setPendingGuest(true);
              }}>
                <input role="combobox" aria-autocomplete="list" aria-expanded={guestOpen && Boolean(guest.trim())} aria-controls={`${heading}-people-list`}
                  aria-activedescendant={guestOpen && guestResults[guestActive] ? `${heading}-people-list-${guestActive}` : undefined}
                  aria-label={t("calendar.addGuests")} placeholder={t("calendar.addGuests")} value={guest} autoComplete="off"
                  onFocus={() => setGuestOpen(true)} onChange={(change) => { setPendingGuest(false); setGuest(change.target.value); setGuestOpen(true); }}
                  onKeyDown={(key) => {
                    if (inspectPerson(key)) return;
                    if (guestOpen && Boolean(guest.trim())) {
                      if (guestResults.length && (key.key === "ArrowDown" || key.key === "ArrowUp")) { key.preventDefault(); setGuestActive((guestActive + (key.key === "ArrowDown" ? 1 : guestResults.length - 1)) % guestResults.length); return; }
                      if (key.key === "Escape") { key.preventDefault(); key.stopPropagation(); setGuestOpen(false); return; }
                    }
                    if (key.key === "Enter" && !composing(key)) {
                      key.preventDefault();
                      if (guestOpen && guestResults[guestActive]) addGuestEntry(guestResults[guestActive]);
                      else if (guest.trim()) setPendingGuest(true);
                    }
                  }}/>
                {guestOpen && Boolean(guest.trim()) && <div className="pp-popup">
                  <PeopleList id={`${heading}-people-list`} label={t("workspace.people.people")} results={guestResults} active={guestActive} loading={guestSearch.loading} failed={guestSearch.failed} more={guestSearch.more} showSourceBadge
                    onPick={addGuestEntry} onActive={setGuestActive}/>
                </div>}
              </div>
              <InviteGroup people={people} guests={guests} change={setGuests}/>
              <GuestList guests={guests} remove={id => setGuests(current => current.filter(guest => guest.id !== id))}/>
              {suggestions && allDay && <p>{t("calendar.noAvailability")}</p>}
              {canSuggest && (!fullscreen || suggestions) && suggest && <SchedulingSuggestion key={JSON.stringify([me, calendar, guests[0].id, startDate, startTime, endTime, timeZone])}
                input={{ guest: guests[0].id, date: startDate, timeZone, preferredStart: startTime, durationMinutes: duration }} apply={applyTime}/>}
              {canSuggest && !fullscreen && !allDay && (
                <div className="cal-ai-toggle-row">
                  <button type="button" className="cal-text-button" onClick={() => setShowAi(!showAi)}>
                    <AgentEntryMark size={16}/>
                    {showAi ? t("calendar.ai.hideAssistant") : t("calendar.ai.openAssistant")}
                  </button>
                </div>
              )}
              {canSuggest && (suggestions || showAi) && !allDay && (
                <AiScheduleAssistant attendees={guests.map((g) => g.id)} date={startDate as PlainDate} timeZone={timeZone}
                  durationMinutes={duration > 0 ? duration : 30} preferredStart={startTime} excludeEventId={event?.id}
                  onApply={applyAiSlot}/>
              )}
            </div>
          </div>
          {!suggestions && !calendar.startsWith("google-") && (fullscreen || event?.guestPermissions || guests.length > 0) &&
            <fieldset className="cal-guest-options">
              <legend>{t("calendar.guestPermissions")}</legend>
              {(["modify", "invite", "seeList"] as const).map(key => <label key={key} className="cal-check">
                <Checkbox checked={permissions[key]} onChange={e => setPermissions({ ...permissions, [key]: e.target.checked })}/>
                {t({ modify: "calendar.guestModify", invite: "calendar.guestInvite", seeList: "calendar.guestList" }[key])}
              </label>)}
            </fieldset>}
          {availableResources.length > 0 && <div className="cal-row"><Monitor size={20} aria-hidden/>
            <div className="cal-fields cal-guests">
              <div className="cal-resource-picker">
                <SelectControl aria-label={t("calendar.resource.picker")} value={resourceChoice}
                  onChange={(e) => {
                    const chosen = e.target.value;
                    if (chosen && !selectedResources.includes(chosen)) setSelectedResources([...selectedResources, chosen]);
                    setResourceChoice("");
                  }}>
                  <option value="">{t("calendar.resource.addPrompt")}</option>
                  {availableResources.filter((r) => !selectedResources.includes(r.id)).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}{r.capacity ? ` (${r.capacity})` : ""}{r.buildingName ? ` · ${r.buildingName}` : ""}{r.available === false ? ` · ${t("calendar.resource.busyTag")}` : ` · ${t("calendar.resource.freeTag")}`}
                    </option>
                  ))}
                </SelectControl>
              </div>
              {selectedResources.length > 0 && <ul aria-label={t("calendar.resource.selectedList")}>
                {selectedResources.map((rid) => {
                  const info = availableResources.find((r) => r.id === rid);
                  const existing = event?.resources?.find((r) => r.id === rid);
                  const label = info?.name ?? existing?.name ?? rid;
                  return <li key={rid}>
                    <span>{label}{info?.available === false ? ` (${t("calendar.resource.busyTag")})` : ""}</span>
                    <button type="button" className="cal-round small" aria-label={t("calendar.resource.removeNamed", { name: label })}
                      onClick={() => setSelectedResources(selectedResources.filter((id) => id !== rid))}><X size={16}/></button>
                  </li>;
                })}
              </ul>}
            </div>
          </div>}
        </div>
      </div>
      {problem && !choices && <p className="cal-problem" role="alert">{problem}</p>}
      {!fullscreen && <div className="cal-dialog-actions">{saveButton}</div>}
    </form>
    {asking && <ScopeDialog title={t("calendar.editRecurring")} choices={permissionsChanged || declineMessage !== (event?.declineMessage ?? "") || color !== event?.color || lines !== event?.descriptionLines || rule !== event?.recurrence || meetingChanged || filesChanged || kindChanged || resourcesChanged ? ["following", "all"] : undefined} onClose={() => setAsking(false)} onChoose={(scope) => { setAsking(false); void save(scope); }}/>}
  </Modal>;
}
