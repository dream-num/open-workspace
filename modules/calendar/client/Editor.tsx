import { useEffect, useMemo, useState } from "react";
import { calendarColors, type CalendarEvent, type CalendarSummary, type FreeBusy } from "@open-workspace/calendar-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { Trash2, X } from "@open-workspace/client-core/ui/icons";
import type { TimeZoneId } from "@open-workspace/core/localization";
import * as api from "./api";
import { DstChoice, Guests, repeatLabel, ruleOf, TimeFields, useTimeForm, type Draft, type RepeatChoice } from "./dialogs";
import { formatHour, zoneName } from "./format";
import { addDays, minutesBetweenLocal, time } from "./time";

/** An RRULE as the custom field's hint: machine syntax, the same in every language. */
const RULE_EXAMPLE = "FREQ=WEEKLY;BYDAY=MO,WE";

/*
 * The page "More options" opens, and the one an event is edited on, after Google Calendar's: the title, the time
 * with All day, Time zone and how it repeats; Event details and Find a time; the guests beside them.
 */
export default function Editor({ id, draft, zone, locale, calendars, settings, onDone, ask }: {
  id?: string; draft?: Draft; zone: TimeZoneId; locale: string; calendars: CalendarSummary[]; settings?: api.Settings;
  onDone: (saved?: CalendarEvent) => void;
  ask: (kind: "edit" | "delete", event: CalendarEvent, run: (scope: "this" | "following" | "all") => Promise<void>) => void;
}) {
  const t = useT();
  const [event, setEvent] = useState<CalendarEvent | null | undefined>(id ? undefined : null);
  const [failure, setFailure] = useState("");
  useEffect(() => { if (id) void api.getEvent(decodeURIComponent(id)).then(setEvent, (error: unknown) => { setEvent(null); setFailure(error instanceof Error ? error.message : String(error)); }); }, [id]);
  if (event === undefined) return null;
  const start = event ? event.start : draft?.start ?? `${time.dateOf(time.fromEpochMilliseconds(Date.now()), zone)}T09:00:00`;
  const initial: Draft = event
    ? { start, minutes: event.allDay ? 0 : minutesBetweenLocal(event.start, event.end), allDay: event.allDay, title: event.title, location: event.location, description: event.description,
      guests: event.attendees.filter((attendee) => !attendee.organizer).map((attendee) => attendee.id), rule: event.recurrence?.rule, calendar: event.calendar, timeZone: event.timeZone }
    : draft ?? { start, minutes: settings?.defaultEventMinutes ?? 60, allDay: false };
  return <EditorForm key={event?.id ?? "new"} t={t} locale={locale} zone={zone} calendars={calendars} event={event ?? undefined} initial={initial}
    end={event?.allDay ? event.end : undefined} failure={failure} onDone={onDone} ask={ask}/>;
}

function EditorForm({ t, locale, zone, calendars, event, initial, end, failure: loadFailure, onDone, ask }: {
  t: (id: string, params?: Record<string, string | number>) => string; locale: string; zone: TimeZoneId; calendars: CalendarSummary[]; event?: CalendarEvent; initial: Draft; end?: string; failure: string;
  onDone: (saved?: CalendarEvent) => void; ask: (kind: "edit" | "delete", event: CalendarEvent, run: (scope: "this" | "following" | "all") => Promise<void>) => void;
}) {
  const form = useTimeForm(initial, initial.timeZone ?? zone, initial.minutes || 60);
  useEffect(() => { if (end) form.setEndDate(addDays(end, -1)); }, [end]);
  const [title, setTitle] = useState(initial.title ?? "");
  const [location, setLocation] = useState(initial.location ?? "");
  const [description, setDescription] = useState(initial.description ?? "");
  const [calendar, setCalendar] = useState(initial.calendar ?? calendars.find((entry) => entry.primary)?.id ?? calendars[0]?.id);
  const [transparency, setTransparency] = useState<"busy" | "free">(event?.transparency ?? (initial.allDay ? "free" : "busy"));
  const [visibility, setVisibility] = useState<"default" | "public" | "private">(event?.visibility ?? "default");
  const [color, setColor] = useState<string>(event?.color ?? "");
  const known = (["none", "daily", "weekly", "monthly", "yearly", "weekdays"] as RepeatChoice[]).find((choice) => ruleOf(choice, form.startDate) === initial.rule) ?? (initial.rule ? "custom" : "none");
  const [repeat, setRepeat] = useState<RepeatChoice | "custom">(known);
  const [custom, setCustom] = useState(initial.rule ?? "");
  const [tab, setTab] = useState<"details" | "find">("details");
  const [guests, setGuests] = useState<{ id: string; name: string }[]>(() => (event?.attendees ?? []).filter((attendee) => !attendee.organizer).map((attendee) => ({ id: attendee.id, name: attendee.name })));
  const [failure, setFailure] = useState(loadFailure);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (event || !initial.guests?.length) return;
    void api.members().then((members) => setGuests(initial.guests!.map((guest) => ({ id: guest, name: members.find((member) => member.userId === guest)?.name ?? guest }))), () => undefined);
  }, []);
  const chosen = calendars.find((entry) => entry.id === calendar);
  const readOnly = Boolean(event && !event.canEdit);
  const policy = form.dst ?? event?.dst ?? { skipped: "shiftForward", repeated: "earlier" };
  const instants = form.allDay ? undefined : (() => { try { return { from: time.toInstant(form.start, form.timeZone, policy)!, to: time.toInstant(form.end, form.timeZone, policy)! }; } catch { return undefined; } })();
  const rule = repeat === "custom" ? custom.trim() : ruleOf(repeat, form.startDate);
  const changes: api.EventChanges = {
    title, allDay: form.allDay, start: form.start, end: form.end, ...(form.allDay ? {} : { timeZone: form.timeZone }),
    recurrence: rule ? { rule } : null, attendees: guests.map((guest) => guest.id), location, description, transparency, visibility, color: color || null, ...(form.dst ? { dst: form.dst } : {}),
  };
  const save = async () => {
    if (form.needsChoice) return;
    setFailure("");
    setSaving(true);
    try {
      if (!event) {
        const { recurrence, color: chosenColor, ...rest } = changes;
        onDone(await api.createEvent({ ...rest, calendar, ...(recurrence ? { recurrence } : {}), ...(chosenColor ? { color: chosenColor } : {}) }));
        return;
      }
      if (event.seriesId) {
        const { recurrence: _ignored, ...rest } = changes;
        ask("edit", event, async (scope) => {
          try { onDone(await api.updateEvent(event.id, scope === "this" ? rest : changes, scope, event.version)); } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
        });
        return;
      }
      onDone(await api.updateEvent(event.id, changes, undefined, event.version));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  const zones = useMemo(() => time.zones(), []);
  return <div className="cal-editor">
    <header className="cal-editor-bar">
      <button type="button" className="cal-icon" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={() => onDone()}><X size={24}/></button>
      <input className="cal-editor-title" aria-label={t("calendar.addTitle")} placeholder={t("calendar.addTitle")} value={title} readOnly={readOnly} onChange={(change) => setTitle(change.target.value)}/>
      {event?.canEdit && <button type="button" className="cal-icon" aria-label={t("calendar.deleteEvent")} title={t("calendar.deleteEvent")}
        onClick={() => ask("delete", event, async (scope) => { await api.deleteEvent(event.id, event.seriesId ? scope : undefined); onDone(); })}><Trash2 size={22}/></button>}
      <button type="button" className="cal-filled" disabled={saving || readOnly || Boolean(form.needsChoice)} onClick={() => void save()}>{t("calendar.save")}</button>
    </header>
    <div className="cal-editor-when">
      <TimeFields t={t} form={form}/>
      {!form.allDay && <select aria-label={t("calendar.timeZone")} value={form.timeZone} onChange={(change) => { form.setTimeZone(change.target.value); form.setDst(undefined); }}>
        {!zones.includes(form.timeZone) && <option value={form.timeZone}>{form.timeZone}</option>}
        {zones.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
      </select>}
      <select aria-label={t("calendar.repeat.label")} value={repeat} onChange={(change) => setRepeat(change.target.value as RepeatChoice | "custom")}>
        {(["none", "daily", "weekly", "monthly", "yearly", "weekdays"] as RepeatChoice[]).map((choice) => <option key={choice} value={choice}>{repeatLabel(t, locale, choice, form.startDate)}</option>)}
        <option value="custom">{t("calendar.repeat.customChoice")}</option>
      </select>
      {repeat === "custom" && <input className="cal-rule" aria-label={t("calendar.repeat.rule")} placeholder={RULE_EXAMPLE} value={custom} onChange={(change) => setCustom(change.target.value)}/>}
      {!form.allDay && form.timeZone !== zone && <p className="cal-editor-zone">{t("calendar.zoneDiffers", { zone: zoneName(locale, form.timeZone, form.startDate) })}</p>}
    </div>
    {form.needsChoice && <DstChoice t={t} locale={locale} resolution={form.needsChoice} onChoose={form.setDst} onMove={form.setStartTime}/>}
    {failure && <p className="cal-field-error" role="alert">{failure}</p>}
    <div className="cal-editor-body">
      <section className="cal-editor-main">
        <div className="cal-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "details"} onClick={() => setTab("details")}>{t("calendar.eventDetails")}</button>
          <button type="button" role="tab" aria-selected={tab === "find"} onClick={() => setTab("find")}>{t("calendar.findTime")}</button>
        </div>
        {tab === "details" ? <div className="cal-editor-details" role="tabpanel">
          <input aria-label={t("calendar.addLocation")} placeholder={t("calendar.addLocation")} value={location} readOnly={readOnly} onChange={(change) => setLocation(change.target.value)}/>
          <button type="button" className="cal-tonal" disabled title={t("calendar.conferencingLater")}>{t("calendar.addConferencing")}</button>
          <div className="cal-editor-line">
            <select aria-label={t("calendar.calendarField")} value={calendar} disabled={Boolean(event)} onChange={(change) => setCalendar(change.target.value)}>
              {calendars.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              {event && !calendars.some((entry) => entry.id === event.calendar) && <option value={event.calendar}>{event.organizer.name}</option>}
            </select>
            <select aria-label={t("calendar.eventColor")} value={color} disabled={readOnly} onChange={(change) => setColor(change.target.value)}>
              <option value="">{t("calendar.calendarColor", { name: chosen?.name ?? "" })}</option>
              {calendarColors.map(([key, value]) => <option key={key} value={value}>{t(`calendar.color.${key}`)}</option>)}
            </select>
          </div>
          <div className="cal-editor-line">
            <select aria-label={t("calendar.showAs")} value={transparency} disabled={readOnly} onChange={(change) => setTransparency(change.target.value as "busy" | "free")}>
              <option value="busy">{t("calendar.busy")}</option><option value="free">{t("calendar.free")}</option>
            </select>
            <select aria-label={t("calendar.visibility.label")} value={visibility} disabled={readOnly} onChange={(change) => setVisibility(change.target.value as "default" | "public" | "private")}>
              {(["default", "public", "private"] as const).map((entry) => <option key={entry} value={entry}>{t(`calendar.visibility.${entry}`)}</option>)}
            </select>
          </div>
          <textarea aria-label={t("calendar.addDescription")} placeholder={t("calendar.addDescription")} value={description} readOnly={readOnly} onChange={(change) => setDescription(change.target.value)}/>
        </div> : <FindTime t={t} locale={locale} zone={zone} day={form.startDate} me={chosen?.owner} guests={guests} from={instants?.from} to={instants?.to}/>}
      </section>
      <aside className="cal-editor-guests" aria-label={t("calendar.guests")}>
        <h2>{t("calendar.guests")}</h2>
        {readOnly ? <ul className="cal-guest-list">{guests.map((guest) => <li key={guest.id}>{guest.name}</li>)}</ul>
          : <Guests t={t} guests={guests} setGuests={setGuests} from={instants?.from} to={instants?.to} organizer={chosen?.owner.id}/>}
      </aside>
    </div>
  </div>;
}

/** Find a time: the day's busy spans of the organizer and each guest, side by side, with the event's time marked. */
function FindTime({ t, locale, zone, day, me, guests, from, to }: {
  t: (id: string, params?: Record<string, string | number>) => string; locale: string; zone: TimeZoneId; day: string; me?: { id: string; name: string };
  guests: { id: string; name: string }[]; from?: string; to?: string;
}) {
  const people = [...(me ? [me] : []), ...guests];
  const [answers, setAnswers] = useState<FreeBusy[]>([]);
  const key = people.map((person) => person.id).join(",");
  useEffect(() => {
    if (!key) return;
    const start = time.startOfDay(day, zone);
    void api.freeBusy(key.split(","), start, time.startOfDay(addDays(day, 1), zone)).then(setAnswers, () => setAnswers([]));
  }, [key, day, zone]);
  const top = (instant: string) => (minutesBetweenLocal(`${day}T00:00:00`, time.toLocal(instant, zone)) / 60) * 48;
  return <div className="cal-find" role="tabpanel" aria-label={t("calendar.findTime")}>
    <div className="cal-find-heads"><span/>{people.map((person) => <span key={person.id}>{person.name}</span>)}</div>
    <div className="cal-find-grid">
      <div className="cal-hours" aria-hidden="true">{Array.from({ length: 24 }, (_, hour) => <div key={hour} className="cal-hour"><span>{hour ? formatHour(locale, hour) : ""}</span></div>)}</div>
      {people.map((person) => {
        const answer = answers.find((entry) => entry.person.id === person.id);
        return <div key={person.id} className="cal-find-column" aria-label={person.name}>
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="cal-slot"/>)}
          {answer && !answer.visible && <p className="cal-find-hidden">{t("calendar.freeBusyHidden")}</p>}
          {answer?.busy.map((block) => <div key={block.start} className="cal-find-busy" style={{ top: top(block.start), height: Math.max(8, top(block.end) - top(block.start)) }}>{t("calendar.busy")}</div>)}
          {from && to && <div className="cal-find-event" style={{ top: top(from), height: Math.max(8, top(to) - top(from)) }}/>}
        </div>;
      })}
    </div>
  </div>;
}
