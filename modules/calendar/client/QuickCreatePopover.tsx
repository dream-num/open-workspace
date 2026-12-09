import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { appointmentMeetingType } from "@open-workspace/calendar-contracts/booking";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { composing } from "@open-workspace/client-core/text";
import { AlignLeft, Building, CalendarDays, Clock3, ListChecks, Video, X } from "@open-workspace/client-core/ui/icons";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { MEETING_CODE } from "@open-workspace/core/meeting-code";
import { addDays } from "@open-workspace/intl/time";
import { calendarApi, type CalendarView, type EventKind, type TimeInput } from "./api";
import type { Draft } from "./EventDialog";
import { dateText } from "./format";
import { anchoredPopoverPosition, repeatChoices, type AnchorRect } from "./layout";
import { dueInput, todosApi, type TodoList } from "./todos";

/*
 * Floating Google Calendar quick-create popover anchored next to the dragged time slot or multi-day selection
 * (docs/ui/calendar.md: 448px wide, radius 28px, 22px underlined title field, Event/Task/Out-of-office/Focus-time
 * chips, compact icon rows, "More options" -> full EventDialog, and filled "Save" pill).
 */

const pad = (value: number) => String(value).padStart(2, "0");
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;

export function QuickCreatePopover({ draft, anchor, calendars, todoLists, todosOff, zone, onClose, onSaved, onMoreOptions }: {
  draft: Draft;
  anchor?: AnchorRect;
  calendars: CalendarView[];
  todoLists: TodoList[];
  todosOff?: string;
  zone: TimeZoneId;
  onClose: () => void;
  onSaved: (message: string) => void;
  onMoreOptions: (draft: Draft) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const heading = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();

  const writable = calendars.filter((calendar) => calendar.access === "write" || calendar.access === "manage");
  const meetApp = appById("meet");
  const meetAvailable = Boolean(meetApp && meetApp.state !== "planned" && !turnedOff(meetApp, session?.servicesOff));
  const isGuest = session?.principal?.workspace?.role === "guest";
  const canAddMeet = meetAvailable && !isGuest;

  const startMinutes = draft.minutes ?? 9 * 60;
  const endMinutes = draft.endMinutes ?? Math.min(startMinutes + 60, 24 * 60 - 1);

  const [mode, setMode] = useState<"event" | "task">("event");
  const [eventKind, setEventKind] = useState<EventKind>(draft.eventKind ?? "default");
  const [title, setTitle] = useState(draft.title ?? "");
  const [allDay, setAllDay] = useState(Boolean(draft.allDay));
  const [startDate, setStartDate] = useState<string>(draft.date);
  const [endDate, setEndDate] = useState<string>(draft.endDate ?? draft.date);
  const [startTime, setStartTime] = useState(clock(startMinutes));
  const [endTime, setEndTime] = useState(clock(Math.min(endMinutes, 24 * 60 - 1)));
  const [rule, setRule] = useState<string | null>(draft.recurrence ?? null);
  const [location, setLocation] = useState(draft.location ?? "");
  const [description, setDescription] = useState(draft.description ?? "");
  const [calendar, setCalendar] = useState(draft.calendar ?? writable.find((entry) => entry.primary)?.id ?? writable[0]?.id ?? "");
  const [taskList, setTaskList] = useState(todoLists.find((entry) => entry.primary)?.id ?? todoLists[0]?.id ?? "");
  const [meetingCode, setMeetingCode] = useState<string>();
  const [meetingId, setMeetingId] = useState<string>();
  const [addingMeet, setAddingMeet] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();

  const floating = Boolean(anchor && typeof window !== "undefined" && window.innerWidth >= 768);

  useLayoutEffect(() => {
    if (!floating || !anchor) { setPos(undefined); return; }
    const height = popoverRef.current?.offsetHeight || 480;
    setPos(anchoredPopoverPosition(anchor, 448, height, { width: window.innerWidth, height: window.innerHeight }));
  }, [floating, anchor, mode, allDay, meetingCode, problem]);

  useEffect(() => {
    if (!floating) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (popoverRef.current?.contains(ev.target as Node)) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !composing(ev)) { ev.preventDefault(); onClose(); }
    };
    const timer = window.setTimeout(() => document.addEventListener("pointerdown", onPointerDown), 0);
    window.addEventListener("keydown", onKey);
    return () => { window.clearTimeout(timer); document.removeEventListener("pointerdown", onPointerDown); window.removeEventListener("keydown", onKey); };
  }, [floating, onClose]);

  const addMeet = async () => {
    if (addingMeet || meetingId) return;
    setAddingMeet(true);
    setProblem(undefined);
    try {
      const created = await callCapability<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: title.trim() || t("calendar.noTitle") });
      setMeetingId(created.meeting.id);
      setMeetingCode(MEETING_CODE.test(created.meeting.code) ? created.meeting.code : undefined);
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setAddingMeet(false);
    }
  };

  const buildDraftForFull = (): Draft => {
    const startMin = Number(startTime.slice(0, 2)) * 60 + Number(startTime.slice(3, 5));
    const endMin = Number(endTime.slice(0, 2)) * 60 + Number(endTime.slice(3, 5));
    return {
      date: startDate as PlainDate,
      endDate: endDate as PlainDate,
      minutes: startMin,
      endMinutes: endMin > startMin ? endMin : Math.min(startMin + 60, 24 * 60 - 1),
      allDay,
      title,
      location,
      description,
      eventKind,
      calendar,
      recurrence: rule,
      attendees: draft.attendees,
    };
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (saving) return;
    setSaving(true);
    setProblem(undefined);
    try {
      if (mode === "task") {
        const cleanTitle = title.trim();
        if (!cleanTitle) { setProblem(t("calendar.tasks.needsTitle")); setSaving(false); return; }
        const due = startDate ? dueInput(startDate as PlainDate, allDay ? undefined : startTime) : undefined;
        await todosApi.create({
          title: cleanTitle,
          notes: description.trim() || undefined,
          list: taskList || undefined,
          ...(due ? { due, ...(due.includes("T") ? { dueTimeZone: zone } : {}) } : {}),
          ...(!allDay && startDate ? { planned: { start: `${startDate}T${startTime}:00`, end: `${endDate || startDate}T${endTime}:00`, timeZone: zone } } : {}),
        });
        onSaved(t("calendar.tasks.created"));
        return;
      }
      const timeInput: TimeInput = allDay
        ? { kind: "allDay", start: startDate, end: addDays(endDate < startDate ? startDate : endDate, 1) }
        : { kind: "zoned", start: `${startDate}T${startTime}:00`, end: `${endDate < startDate ? startDate : endDate}T${endTime}:00`, timeZone: zone };
      await calendarApi.create({
        calendar: calendar || undefined,
        title: title.trim(),
        time: timeInput,
        ...(rule ? { recurrence: rule } : {}),
        location: location.trim() || undefined,
        description: description.trim() || undefined,
        eventKind,
        ...(meetingId ? { attachments: [{ type: appointmentMeetingType, id: meetingId }] } : {}),
      });
      onSaved(t("calendar.saved"));
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const repeats = repeatChoices((startDate || draft.date) as PlainDate, !allDay);
  const selectedCalendar = writable.find((entry) => entry.id === calendar);
  const summaryText = allDay
    ? (startDate === endDate
      ? dateText(startDate as PlainDate, locale, { weekday: "long", month: "long", day: "numeric" })
      : `${dateText(startDate as PlainDate, locale, { weekday: "short", month: "short", day: "numeric" })} – ${dateText(endDate as PlainDate, locale, { weekday: "short", month: "short", day: "numeric" })}`)
    : `${dateText(startDate as PlainDate, locale, { weekday: "long", month: "long", day: "numeric" })}`;

  const content = <form className="cal-quick-form" onSubmit={(ev) => void submit(ev)}>
    <div className="cal-dialog-head">
      <h2 id={heading} className="cal-visually-hidden">{t(mode === "task" ? "calendar.tasks.newTask" : "calendar.newEvent")}</h2>
      <button type="button" className="cal-round" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={18}/></button>
    </div>
    <input className="cal-title-field" aria-label={t("calendar.addTitle")} placeholder={t("calendar.addTitle")} autoFocus value={title}
      onChange={(ev) => setTitle(ev.target.value)}/>
    <div className="cal-kind-tabs" role="tablist" aria-label={t("calendar.eventKind.label")}>
      <button type="button" role="tab" aria-selected={mode === "event" && eventKind === "default"}
        className={`cal-kind-tab ${mode === "event" && eventKind === "default" ? "chosen" : ""}`}
        onClick={() => { setMode("event"); setEventKind("default"); }}>{t("calendar.createEvent")}</button>
      {!todosOff && <button type="button" role="tab" aria-selected={mode === "task"}
        className={`cal-kind-tab ${mode === "task" ? "chosen" : ""}`}
        onClick={() => setMode("task")}>{t("calendar.createTask")}</button>}
      <button type="button" role="tab" aria-selected={mode === "event" && eventKind === "focusTime"}
        className={`cal-kind-tab ${mode === "event" && eventKind === "focusTime" ? "chosen" : ""}`}
        onClick={() => { setMode("event"); setEventKind("focusTime"); }}>{t("calendar.eventKind.focusTime")}</button>
      <button type="button" role="tab" aria-selected={mode === "event" && eventKind === "outOfOffice"}
        className={`cal-kind-tab ${mode === "event" && eventKind === "outOfOffice" ? "chosen" : ""}`}
        onClick={() => { setMode("event"); setEventKind("outOfOffice"); }}>{t("calendar.eventKind.outOfOffice")}</button>
    </div>

    <div className="cal-row">
      <Clock3 size={20} aria-hidden/>
      <div className="cal-fields cal-quick-time">
        <div className="cal-quick-date-summary">{summaryText}</div>
        <div className="cal-fields">
          <input type="date" aria-label={t("calendar.startDate")} value={startDate} onChange={(ev) => {
            const next = ev.target.value;
            setStartDate(next);
            if (endDate < next) setEndDate(next);
          }}/>
          {!allDay && <input type="time" aria-label={t("calendar.startTime")} value={startTime} onChange={(ev) => setStartTime(ev.target.value)}/>}
          <span>–</span>
          {!allDay && <input type="time" aria-label={t("calendar.endTime")} value={endTime} onChange={(ev) => setEndTime(ev.target.value)}/>}
          {(allDay || endDate !== startDate) && <input type="date" aria-label={t("calendar.endDate")} value={endDate} min={startDate} onChange={(ev) => setEndDate(ev.target.value)}/>}
        </div>
        <div className="cal-quick-time-opts">
          <label className="cal-check"><input type="checkbox" checked={allDay} onChange={(ev) => setAllDay(ev.target.checked)}/>{t("calendar.allDay")}</label>
          {mode === "event" && <select aria-label={t("calendar.repeat")} value={rule ?? ""} onChange={(ev) => setRule(ev.target.value || null)}>
            {repeats.map((choice) => <option key={choice.id} value={choice.rule ?? ""}>
              {t(`calendar.repeat.${choice.id}`, { day: new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(new Date(`${startDate || draft.date}T12:00:00Z`)) })}
            </option>)}
          </select>}
        </div>
      </div>
    </div>

    {mode === "event" && canAddMeet && <div className="cal-row cal-meet-row">
      <Video size={20} aria-hidden/>
      {meetingId ? <div className="cal-meet-attached">
        <div className="cal-meet-info"><span>{t("calendar.openMeeting")}</span>{meetingCode && <span className="cal-muted">{meetingCode}</span>}</div>
        <button type="button" className="cal-round tiny" aria-label={t("calendar.meet.remove")} onClick={() => { setMeetingId(undefined); setMeetingCode(undefined); }}><X size={14}/></button>
      </div> : <button type="button" className="cal-meet-add" disabled={addingMeet} onClick={() => void addMeet()}>{t("calendar.meet.add")}</button>}
    </div>}

    {mode === "event" && <div className="cal-row">
      <Building size={20} aria-hidden/>
      <input aria-label={t("calendar.addLocation")} placeholder={t("calendar.addLocation")} value={location} onChange={(ev) => setLocation(ev.target.value)}/>
    </div>}

    <div className="cal-row">
      <AlignLeft size={20} aria-hidden/>
      <input aria-label={t(mode === "task" ? "calendar.tasks.addDetails" : "calendar.addDescription")}
        placeholder={t(mode === "task" ? "calendar.tasks.addDetails" : "calendar.addDescription")}
        value={description} onChange={(ev) => setDescription(ev.target.value)}/>
    </div>

    {mode === "event" && writable.length > 0 && <div className="cal-row">
      <CalendarDays size={20} aria-hidden/>
      <div className="cal-fields">
        {selectedCalendar && <span className="cal-swatch-mini" style={{ background: selectedCalendar.color }} aria-hidden/>}
        <select aria-label={t("calendar.calendar")} value={calendar} onChange={(ev) => setCalendar(ev.target.value)}>
          {writable.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </div>
    </div>}

    {mode === "task" && todoLists.length > 0 && <div className="cal-row">
      <ListChecks size={20} aria-hidden/>
      <select aria-label={t("calendar.tasks.list")} value={taskList} onChange={(ev) => setTaskList(ev.target.value)}>
        {todoLists.filter((entry) => entry.access !== "read").map((entry) => (
          <option key={entry.id} value={entry.id}>{entry.primary && entry.title === "My tasks" ? t("calendar.tasks.myTasks") : entry.title}</option>
        ))}
      </select>
    </div>}

    {problem && <p className="cal-problem" role="alert">{problem}</p>}

    <div className="cal-quick-actions">
      {mode === "event" && <button type="button" className="cal-text-button" onClick={() => onMoreOptions(buildDraftForFull())}>{t("calendar.moreOptions")}</button>}
      <button type="submit" className="cal-filled" disabled={saving}>{t("calendar.save")}</button>
    </div>
  </form>;

  if (floating) {
    const fallbackPos = anchor
      ? anchoredPopoverPosition(anchor, 448, 460, { width: window.innerWidth, height: window.innerHeight })
      : { left: 16, top: 80 };
    const place = pos ?? fallbackPos;
    return <div ref={popoverRef} role="dialog" aria-labelledby={heading} className="cal-floating-popover cal-event-dialog cal-quick-popover"
      style={{ left: place.left, top: place.top }}>
      {content}
    </div>;
  }
  return <Modal className="cal-event-dialog" labelledBy={heading} onClose={onClose}>{content}</Modal>;
}
