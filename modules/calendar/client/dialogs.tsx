import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { CalendarEvent, CalendarSummary, Recurrence, Response } from "@open-workspace/calendar-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Briefcase, CalendarDays, Clock3, Lock, MapPin, Notes, Paperclip, Pencil, Repeat, Trash2, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import type { DstPolicy, LocalDateTime, PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import type { LocalTimeResolution } from "@open-workspace/core/time";
import * as api from "./api";
import { formatDate, formatLocalTime, formatTimeRange, zoneName } from "./format";
import { PeopleSearch } from "./Side";
import { addDays, minutesBetweenLocal, shownTimes, time, weekdayPosition } from "./time";
import { eventTitle } from "./views";

type T = (id: string, params?: Record<string, string | number>) => string;

/** A new event as it is being made: where the grid was clicked or dragged, before it has a title. */
export interface Draft { start: LocalDateTime | PlainDate; minutes: number; allDay: boolean; title?: string; guests?: string[]; location?: string; description?: string; rule?: string; calendar?: string; timeZone?: TimeZoneId }

const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
export type RepeatChoice = "none" | "daily" | "weekly" | "monthly" | "yearly" | "weekdays";
/** The rules of the choices Google Calendar offers under "Does not repeat", for a start on `date`. */
export function ruleOf(choice: RepeatChoice, date: PlainDate): string | undefined {
  const position = weekdayPosition(date);
  const day = DAYS[position.weekday - 1];
  switch (choice) {
    case "daily": return "FREQ=DAILY";
    case "weekly": return `FREQ=WEEKLY;BYDAY=${day}`;
    case "monthly": return `FREQ=MONTHLY;BYDAY=${position.ordinal === 5 ? -1 : position.ordinal}${day}`;
    case "yearly": return "FREQ=YEARLY";
    case "weekdays": return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
    default: return undefined;
  }
}
/** What a rule says, in words, when it is one of the choices; its RRULE otherwise. */
export function describeRule(t: T, locale: string, rule: string, start: PlainDate): string {
  for (const choice of ["daily", "weekly", "monthly", "yearly", "weekdays"] as RepeatChoice[]) {
    if (ruleOf(choice, start) === rule) return repeatLabel(t, locale, choice, start);
  }
  return t("calendar.repeat.custom", { rule });
}
export function repeatLabel(t: T, locale: string, choice: RepeatChoice, date: PlainDate) {
  const weekday = formatDate(locale, date, { weekday: "long" });
  const position = weekdayPosition(date);
  if (choice === "weekly") return t("calendar.repeat.weekly", { weekday });
  if (choice === "monthly") return t("calendar.repeat.monthly", { ordinal: ["first", "second", "third", "fourth", "last"][position.ordinal - 1], weekday });
  if (choice === "yearly") return t("calendar.repeat.yearly", { date: formatDate(locale, date, { month: "long", day: "numeric" }) });
  return t(`calendar.repeat.${choice}`);
}

/** Places a card next to what it is about, inside the window, as Google Calendar's dialog and card are. */
function usePlacement(anchor: DOMRect, width: number) {
  const card = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  useLayoutEffect(() => {
    const place = () => {
      const height = card.current?.offsetHeight ?? 400;
      const right = anchor.right + 8 + width <= window.innerWidth - 8;
      const left = right ? anchor.right + 8 : Math.max(8, anchor.left - 8 - width);
      const top = Math.min(Math.max(8, anchor.top), Math.max(8, window.innerHeight - height - 8));
      setPlace((before) => before.left === left && before.top === top ? before : { left, top });
    };
    place();
    // A card that grows, as the dialog does when its time opens, moves up to stay inside the window.
    const watcher = new ResizeObserver(place);
    if (card.current) watcher.observe(card.current);
    window.addEventListener("resize", place);
    return () => { watcher.disconnect(); window.removeEventListener("resize", place); };
  }, [anchor, width]);
  return { card, style: { left: place.left, top: place.top, width } };
}

function useEscape(close: () => void) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
}

/**
 * What a skipped or repeated start needs the person to choose (GLB-030), with the choices as buttons. A skipped time
 * is moved to the clock time it would show, keeping the length; a repeated one keeps its time and names which of the two.
 */
export function DstChoice({ t, locale, resolution, onChoose, onMove }: { t: T; locale: string; resolution: LocalTimeResolution; onChoose: (policy: DstPolicy) => void; onMove: (time: string) => void }) {
  const date = formatDate(locale, resolution.local.slice(0, 10), { dateStyle: "long" });
  const at = formatLocalTime(locale, resolution.local);
  const zone = zoneName(locale, resolution.timeZone, resolution.local.slice(0, 10));
  if (resolution.kind === "skipped") {
    const shown = formatLocalTime(locale, time.toLocal(resolution.candidates[1], resolution.timeZone));
    return <div className="cal-dst" role="alert">
      <p>{t("calendar.dst.skipped", { time: at, date, zone, shown })}</p>
      <button type="button" className="cal-tonal" onClick={() => onMove(time.toLocal(resolution.candidates[1], resolution.timeZone).slice(11, 16))}>{t("calendar.dst.useShown", { shown })}</button>
    </div>;
  }
  const offset = (instant: string) => time.offsetOf(instant, resolution.timeZone);
  return <div className="cal-dst" role="alert">
    <p>{t("calendar.dst.repeated", { time: at, date, zone })}</p>
    <button type="button" className="cal-tonal" onClick={() => onChoose({ skipped: "reject", repeated: "earlier" })}>{t("calendar.dst.first", { offset: offset(resolution.candidates[0]) })}</button>
    <button type="button" className="cal-tonal" onClick={() => onChoose({ skipped: "reject", repeated: "later" })}>{t("calendar.dst.second", { offset: offset(resolution.candidates[1]) })}</button>
  </div>;
}

/** The parts of an event's time a form edits, and what they make. */
export function useTimeForm(draft: Draft, zone: TimeZoneId, defaultMinutes: number) {
  const allDayStart = draft.allDay ? draft.start.slice(0, 10) : draft.start.slice(0, 10);
  const initialEnd = draft.allDay ? addDays(allDayStart, 1) : minutesLater(draft.start, draft.minutes || defaultMinutes);
  const [allDay, setAllDay] = useState(draft.allDay);
  const [startDate, setStartDate] = useState(allDayStart);
  const [startTime, setStartTime] = useState(draft.allDay ? "09:00" : draft.start.slice(11, 16));
  const [endDate, setEndDate] = useState(draft.allDay ? allDayStart : initialEnd.slice(0, 10));
  const [endTime, setEndTime] = useState(draft.allDay ? "10:00" : initialEnd.slice(11, 16));
  const [timeZone, setTimeZone] = useState(draft.timeZone ?? zone);
  const [dst, setDst] = useState<DstPolicy>();
  const start = allDay ? startDate : `${startDate}T${startTime}:00`;
  // All day, the form shows the last day, as Google Calendar does; the event keeps the day after it.
  const end = allDay ? addDays(endDate < startDate ? startDate : endDate, 1) : `${endDate}T${endTime}:00`;
  const resolution = allDay || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/.test(start) ? undefined : (() => { try { return time.resolve(start, timeZone); } catch { return undefined; } })();
  const needsChoice = resolution && resolution.kind !== "exact" && !dst ? resolution : undefined;
  return {
    allDay, setAllDay, startDate, setStartDate: (value: string) => {
      // Moving the start keeps the length, as Google Calendar does.
      if (!value) return;
      const shift = Math.round(minutesBetweenLocal(`${startDate}T00:00:00`, `${value}T00:00:00`) / 1440);
      setEndDate(addDays(endDate, shift));
      setStartDate(value);
      setDst(undefined);
    },
    startTime, setStartTime: (value: string) => {
      if (!value) return;
      const length = minutesBetweenLocal(`${startDate}T${startTime}:00`, `${endDate}T${endTime}:00`);
      const next = minutesLater(`${startDate}T${value}:00`, length);
      setStartTime(value); setEndDate(next.slice(0, 10)); setEndTime(next.slice(11, 16)); setDst(undefined);
    },
    endDate, setEndDate, endTime, setEndTime: (value: string) => { if (value) { setEndTime(value); setDst(undefined); } }, timeZone, setTimeZone, dst, setDst, start, end, needsChoice,
  };
}
const minutesLater = (local: string, minutes: number) => {
  const base = time.localDateTime(local);
  const total = Number(base.slice(11, 13)) * 60 + Number(base.slice(14, 16)) + minutes;
  const days = Math.floor(total / 1440);
  const rest = total - days * 1440;
  return `${addDays(base.slice(0, 10), days)}T${String(Math.floor(rest / 60)).padStart(2, "0")}:${String(rest % 60).padStart(2, "0")}:00`;
};

/** The guests of a form, chosen from the organization, each marked busy or free at the event's time (COM-07). */
export function Guests({ t, guests, setGuests, from, to, organizer }: { t: T; guests: { id: string; name: string }[]; setGuests: (guests: { id: string; name: string }[]) => void; from?: string; to?: string; organizer?: string }) {
  const [availability, setAvailability] = useState<Record<string, boolean | undefined>>({});
  const key = guests.map((guest) => guest.id).join(",");
  useEffect(() => {
    if (!key || !from || !to) return;
    let current = true;
    void api.freeBusy(key.split(","), from, to).then((answers) => {
      if (current) setAvailability(Object.fromEntries(answers.map((answer) => [answer.person.id, answer.visible ? answer.busy.length > 0 : undefined])));
    }, () => undefined);
    return () => { current = false; };
  }, [key, from, to]);
  return <div className="cal-guests">
    <PeopleSearch t={t} label={t("calendar.addGuests")} onPick={async (person) => {
      if (person === organizer || guests.some((guest) => guest.id === person)) return;
      const found = (await api.members()).find((member) => member.userId === person);
      setGuests([...guests, { id: person, name: found?.name ?? person }]);
    }}/>
    {guests.length > 0 && <ul className="cal-guest-list" aria-label={t("calendar.guests")}>
      {guests.map((guest) => <li key={guest.id}>
        <span className="cal-avatar" aria-hidden="true">{guest.name.slice(0, 1).toUpperCase()}</span>
        <span>{guest.name}</span>
        {availability[guest.id] !== undefined && <small className={availability[guest.id] ? "busy" : "free"}>{t(availability[guest.id] ? "calendar.guestBusy" : "calendar.guestFree")}</small>}
        <button type="button" className="cal-icon cal-small" aria-label={t("calendar.removeGuest", { name: guest.name })} title={t("calendar.removeGuest", { name: guest.name })}
          onClick={() => setGuests(guests.filter((other) => other.id !== guest.id))}><X size={16}/></button>
      </li>)}
    </ul>}
  </div>;
}

/**
 * The dialog that makes an event where the grid was clicked or dragged, after Google Calendar's: 448px, the
 * title, the kind of entry, the time, guests, conferencing, place, description, the calendar, More options, Save.
 */
export function QuickEvent({ t, locale, zone, draft, anchor, calendars, primary, onClose, onSaved, onMore }: {
  t: T; locale: string; zone: TimeZoneId; draft: Draft; anchor: DOMRect; calendars: CalendarSummary[]; primary?: CalendarSummary;
  onClose: () => void; onSaved: () => Promise<void>; onMore: (draft: Draft) => void;
}) {
  const { card, style } = usePlacement(anchor, 448);
  useEscape(onClose);
  const form = useTimeForm(draft, zone, draft.minutes || 60);
  const [title, setTitle] = useState(draft.title ?? "");
  const [editingTime, setEditingTime] = useState(false);
  const [repeat, setRepeat] = useState<RepeatChoice>("none");
  const [guests, setGuests] = useState<{ id: string; name: string }[]>([]);
  const [showGuests, setShowGuests] = useState(false);
  const [location, setLocation] = useState("");
  const [showLocation, setShowLocation] = useState(false);
  const [description, setDescription] = useState("");
  const [showDescription, setShowDescription] = useState(false);
  const [calendar, setCalendar] = useState(draft.calendar ?? primary?.id ?? calendars[0]?.id);
  const [failure, setFailure] = useState("");
  const [saving, setSaving] = useState(false);
  const chosen = calendars.find((entry) => entry.id === calendar) ?? primary;
  const instants = form.allDay ? undefined : (() => { try { return { from: time.toInstant(form.start, form.timeZone, form.dst ?? { skipped: "shiftForward", repeated: "earlier" })!, to: time.toInstant(form.end, form.timeZone, form.dst ?? { skipped: "shiftForward", repeated: "earlier" })! }; } catch { return undefined; } })();
  const save = async () => {
    if (form.needsChoice) return;
    setSaving(true);
    setFailure("");
    try {
      const rule = ruleOf(repeat, form.startDate);
      await api.createEvent({
        calendar, title, allDay: form.allDay, start: form.start, end: form.end, ...(form.allDay ? {} : { timeZone: form.timeZone }),
        ...(rule ? { recurrence: { rule } as Recurrence } : {}), ...(guests.length ? { attendees: guests.map((guest) => guest.id) } : {}),
        ...(location ? { location } : {}), ...(description ? { description } : {}), ...(form.dst ? { dst: form.dst } : {}),
      });
      await onSaved();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const whenText = form.allDay
    ? formatDate(locale, form.startDate, { weekday: "long", month: "long", day: "numeric" })
    : `${formatDate(locale, form.startDate, { weekday: "long", month: "long", day: "numeric" })} \u00b7 ${formatTimeRange(locale, form.start, form.end.slice(0, 10) === form.startDate ? form.end : `${form.startDate}T23:59:00`)}`;
  return <div className="cal-quick" role="dialog" aria-modal="false" aria-label={t("calendar.newEvent")} ref={card} style={style}
    onKeyDown={(event) => { if (event.key === "Enter" && (event.target as HTMLElement).tagName === "INPUT" && (event.target as HTMLInputElement).type === "text") { event.preventDefault(); void save(); } }}>
    <div className="cal-card-top"><button type="button" className="cal-icon cal-close" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button></div>
    <input className="cal-title-input" autoFocus aria-label={t("calendar.addTitle")} placeholder={t("calendar.addTitle")} value={title} onChange={(event) => setTitle(event.target.value)}/>
    <div className="cal-kinds" role="tablist">
      <button type="button" role="tab" aria-selected="true">{t("calendar.kind.event")}</button>
      <button type="button" role="tab" aria-selected="false" disabled title={t("calendar.kind.taskLater")}>{t("calendar.kind.task")}</button>
      <button type="button" role="tab" aria-selected="false" disabled title={t("calendar.kind.appointmentLater")}>{t("calendar.kind.appointment")}</button>
    </div>
    <Row icon={<Clock3 size={20}/>}>
      {editingTime ? <TimeFields t={t} form={form}/>
        : <button type="button" className="cal-row-button" onClick={() => setEditingTime(true)}>
          <span>{whenText}</span><small>{form.allDay ? t("calendar.allDay") : zoneName(locale, form.timeZone, form.startDate)}{" \u00b7 "}{repeatLabel(t, locale, repeat, form.startDate)}</small>
        </button>}
      {editingTime && <select aria-label={t("calendar.repeat.label")} value={repeat} onChange={(event) => setRepeat(event.target.value as RepeatChoice)}>
        {(["none", "daily", "weekly", "monthly", "yearly", "weekdays"] as RepeatChoice[]).map((choice) => <option key={choice} value={choice}>{repeatLabel(t, locale, choice, form.startDate)}</option>)}
      </select>}
    </Row>
    {form.needsChoice && <DstChoice t={t} locale={locale} resolution={form.needsChoice} onChoose={form.setDst} onMove={form.setStartTime}/>}
    <Row icon={<Users size={20}/>}>
      {showGuests ? <Guests t={t} guests={guests} setGuests={setGuests} from={instants?.from} to={instants?.to} organizer={chosen?.owner.id}/>
        : <button type="button" className="cal-row-button" onClick={() => setShowGuests(true)}>{t("calendar.addGuests")}</button>}
    </Row>
    <Row icon={<Video size={20}/>}><button type="button" className="cal-row-button" disabled title={t("calendar.conferencingLater")}>{t("calendar.addConferencing")}</button></Row>
    <Row icon={<MapPin size={20}/>}>
      {showLocation ? <input autoFocus aria-label={t("calendar.addLocation")} placeholder={t("calendar.addLocation")} value={location} onChange={(event) => setLocation(event.target.value)}/>
        : <button type="button" className="cal-row-button" onClick={() => setShowLocation(true)}>{t("calendar.addLocation")}</button>}
    </Row>
    <Row icon={<Notes size={20}/>}>
      {showDescription ? <textarea autoFocus aria-label={t("calendar.addDescription")} placeholder={t("calendar.addDescription")} value={description} onChange={(event) => setDescription(event.target.value)}/>
        : <button type="button" className="cal-row-button" onClick={() => setShowDescription(true)}>{t("calendar.addDescription")}</button>}
    </Row>
    <Row icon={<CalendarDays size={20}/>}>
      {calendars.length > 1 ? <select aria-label={t("calendar.calendarField")} value={calendar} onChange={(event) => setCalendar(event.target.value)}>
        {calendars.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select> : <span className="cal-row-text"><i className="cal-dot" style={{ background: chosen?.color }}/>{chosen?.name}</span>}
      <small className="cal-row-sub">{t("calendar.busyDefault")}</small>
    </Row>
    {failure && <p className="cal-field-error" role="alert">{failure}</p>}
    <div className="cal-card-actions">
      <button type="button" className="text-button" onClick={() => onMore({ start: form.start, minutes: form.allDay ? 0 : minutesBetweenLocal(form.start, form.end), allDay: form.allDay, title, guests: guests.map((guest) => guest.id), location, description, rule: ruleOf(repeat, form.startDate), calendar, timeZone: form.timeZone })}>
        {t("calendar.moreOptions")}
      </button>
      <button type="button" className="cal-filled" disabled={saving || Boolean(form.needsChoice)} onClick={() => void save()}>{t("calendar.save")}</button>
    </div>
  </div>;
}

/** The date and time inputs of an event, with All day. */
export function TimeFields({ t, form }: { t: T; form: ReturnType<typeof useTimeForm> }) {
  return <div className="cal-time-fields">
    <input type="date" aria-label={t("calendar.startDate")} value={form.startDate} onChange={(event) => form.setStartDate(event.target.value)}/>
    {!form.allDay && <input type="time" step={900} aria-label={t("calendar.startTime")} value={form.startTime} onChange={(event) => form.setStartTime(event.target.value)}/>}
    <span aria-hidden="true">{"\u2013"}</span>
    {!form.allDay && <input type="time" step={900} aria-label={t("calendar.endTime")} value={form.endTime} onChange={(event) => form.setEndTime(event.target.value)}/>}
    <input type="date" aria-label={t("calendar.endDate")} value={form.endDate} onChange={(event) => form.setEndDate(event.target.value)}/>
    <label className="cal-check"><input type="checkbox" checked={form.allDay} onChange={(event) => { form.setAllDay(event.target.checked); form.setDst(undefined); }}/>{t("calendar.allDay")}</label>
  </div>;
}

function Row({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className="cal-form-row"><span className="cal-row-icon" aria-hidden="true">{icon}</span><div className="cal-row-body">{children}</div></div>;
}

/**
 * The card an event opens, after Google Calendar's: its color and title, when it is, with its own zone named when
 * it is not the person's, how it repeats, its guests and their answers, place, description, files, calendar; edit and
 * delete for those who may change it, and Going? for its guests.
 */
export function EventCard({ t, locale, zone, event, anchor, color, calendar, onClose, onEdit, onDelete, onRespond }: {
  t: T; locale: string; zone: TimeZoneId; event: CalendarEvent; anchor: DOMRect; color: string; calendar?: CalendarSummary;
  onClose: () => void; onEdit: () => void; onDelete: () => void; onRespond: (response: Exclude<Response, "needsAction">) => Promise<void>;
}) {
  const { card, style } = usePlacement(anchor, 448);
  useEscape(onClose);
  const [series, setSeries] = useState<CalendarEvent>();
  useEffect(() => { if (event.seriesId) void api.getEvent(event.seriesId).then(setSeries, () => undefined); }, [event.seriesId]);
  const rule = (event.recurrence ?? series?.recurrence)?.rule;
  let when: string;
  let own: string | undefined;
  if (event.allDay) {
    const last = addDays(event.end, -1);
    when = last === event.start ? formatDate(locale, event.start, { weekday: "long", month: "long", day: "numeric" })
      : `${formatDate(locale, event.start, { month: "long", day: "numeric" })} \u2013 ${formatDate(locale, last, { month: "long", day: "numeric", year: "numeric" })}`;
  } else {
    const { start, end } = shownTimes(event, zone);
    when = `${formatDate(locale, start.slice(0, 10), { weekday: "long", month: "long", day: "numeric" })} \u00b7 ${start.slice(0, 10) === end.slice(0, 10) ? formatTimeRange(locale, start, end) : `${formatLocalTime(locale, start)} \u2013 ${formatDate(locale, end.slice(0, 10), { month: "short", day: "numeric" })} ${formatLocalTime(locale, end)}`}`;
    // Each person sees an event in their own zone, with its own named when it differs (GLB-028, GLB-050).
    if (event.timeZone && time.offsetOf(event.startInstant!, event.timeZone) !== time.offsetOf(event.startInstant!, zone)) {
      own = t("calendar.inOwnZone", { time: formatTimeRange(locale, event.start, event.end.slice(0, 10) === event.start.slice(0, 10) ? event.end : `${event.start.slice(0, 10)}T23:59:00`), zone: zoneName(locale, event.timeZone, event.start.slice(0, 10)) });
    }
  }
  const counts = { accepted: 0, declined: 0, tentative: 0, needsAction: 0 };
  for (const attendee of event.attendees) counts[attendee.response]++;
  return <div className="cal-card" role="dialog" aria-modal="false" aria-label={eventTitle(t, event)} ref={card} style={style}>
    <div className="cal-card-top">
      {event.canEdit && <button type="button" className="cal-icon" aria-label={t("calendar.editEvent")} title={t("calendar.editEvent")} onClick={onEdit}><Pencil size={20}/></button>}
      {event.canEdit && <button type="button" className="cal-icon" aria-label={t("calendar.deleteEvent")} title={t("calendar.deleteEvent")} onClick={onDelete}><Trash2 size={20}/></button>}
      <button type="button" className="cal-icon cal-close" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <div className="cal-card-head">
      <i className="cal-square" style={{ background: color }} aria-hidden="true"/>
      <div>
        <h2>{eventTitle(t, event)}</h2>
        <p>{when}</p>
        {own && <p className="cal-card-zone">{own}</p>}
        {rule && <p className="cal-card-repeat"><Repeat size={16}/>{describeRule(t, locale, rule, (series ?? event).start.slice(0, 10))}</p>}
      </div>
    </div>
    {event.attendees.length > 0 && <CardRow icon={<Users size={20}/>}>
      <p>{t("calendar.guestsCount", { count: event.attendees.length })}</p>
      <p className="cal-card-sub">{t("calendar.answers", { yes: counts.accepted, no: counts.declined, maybe: counts.tentative, awaiting: counts.needsAction })}</p>
      <ul className="cal-card-guests">{event.attendees.map((attendee) => <li key={attendee.id}>
        <span className={`cal-avatar ${attendee.response}`} aria-hidden="true">{attendee.name.slice(0, 1).toUpperCase()}</span>
        <span>{attendee.name}{attendee.organizer && <small>{t("calendar.organizer")}</small>}</span>
        <small className="cal-response">{t(`calendar.response.${attendee.response}`)}</small>
      </li>)}</ul>
    </CardRow>}
    {event.location && <CardRow icon={<MapPin size={20}/>}><p>{event.location}</p></CardRow>}
    {event.description && <CardRow icon={<Notes size={20}/>}><p className="cal-card-description">{event.description}</p></CardRow>}
    {event.attachments.length > 0 && <CardRow icon={<Paperclip size={20}/>}>
      {event.attachments.map((file) => <p key={file.id}><a href={`#/open/${encodeURIComponent(file.id)}`}>{file.name}</a></p>)}
      <p className="cal-card-sub">{t("calendar.attachmentAccess")}</p>
    </CardRow>}
    {event.restricted && <CardRow icon={<Lock size={20}/>}><p>{t("calendar.restricted")}</p></CardRow>}
    {calendar && <CardRow icon={<CalendarDays size={20}/>}><p>{calendar.name}</p></CardRow>}
    {!event.restricted && <CardRow icon={<Briefcase size={20}/>}><p>{t(event.transparency === "free" ? "calendar.showFree" : "calendar.showBusy")}{event.visibility === "private" ? ` \u00b7 ${t("calendar.visibility.private")}` : ""}</p></CardRow>}
    {event.myResponse && <div className="cal-going" role="group" aria-label={t("calendar.going")}>
      <span>{t("calendar.going")}</span>
      {(["accepted", "declined", "tentative"] as const).map((response) => <button key={response} type="button" aria-pressed={event.myResponse === response} onClick={() => void onRespond(response)}>
        {t(`calendar.answer.${response}`)}
      </button>)}
    </div>}
  </div>;
}

function CardRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className="cal-card-row"><span className="cal-row-icon" aria-hidden="true">{icon}</span><div>{children}</div></div>;
}

/** Google Calendar's question before changing or deleting an occurrence of a series. */
export function ScopeDialog({ kind, onCancel, onChoose }: { kind: "edit" | "delete"; onCancel: () => void; onChoose: (scope: "this" | "following" | "all") => Promise<void> }) {
  const [scope, setScope] = useState<"this" | "following" | "all">("this");
  const t = useT();
  return <Modal labelledBy="cal-scope" onClose={onCancel} className="cal-dialog cal-scope">
    <h2 id="cal-scope">{t(kind === "edit" ? "calendar.scope.editTitle" : "calendar.scope.deleteTitle")}</h2>
    <div role="radiogroup" aria-labelledby="cal-scope">
      {(["this", "following", "all"] as const).map((choice) => <label key={choice} className="cal-radio">
        <input type="radio" name="cal-scope" checked={scope === choice} onChange={() => setScope(choice)}/>{t(`calendar.scope.${choice}`)}
      </label>)}
    </div>
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onCancel}>{t("calendar.cancel")}</button>
      <button type="button" className="text-button" onClick={() => void onChoose(scope)}>{t("calendar.ok")}</button>
    </div>
  </Modal>;
}
