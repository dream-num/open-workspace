import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { AlignLeft, CalendarDays, ChevronDown, Clock3, Copy, Mail, Plus, Users, Video, X } from "@open-workspace/client-core/ui/icons";
import { Select } from "@open-workspace/client-core/ui/Select";
import { BookingQuestions, BookingReminders } from "./BookingOptions";
import { DescriptionEditor } from "./BookingDescription";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { descriptionText, type AppointmentSchedule, type AppointmentSettings, type BookingWindow } from "@open-workspace/calendar-contracts/booking";
import type { PlainDate, WeekDay } from "@open-workspace/core/localization";
import type { CalendarView } from "./api";
import { additionalPeriod, AdjustedHours, PeriodFields, workday } from "./AdjustedHours";
import { SchedulePreview } from "./SchedulePreview";
import "./schedule-editor.css";

const days: WeekDay[] = [1, 2, 3, 4, 5, 6, 7];
const durations = [15, 30, 45, 60, 90, 120];
function Section({ icon: Icon, title, hint, fold, children }: {
  icon: typeof Clock3; title: string; hint?: string; fold?: boolean; children?: ReactNode;
}) {
  const heading = <><Icon size={20} aria-hidden/><strong>{title}</strong>{hint && <small>{hint}</small>}</>;
  return fold ? <details className="cs-section"><summary>{heading}<ChevronDown size={18} aria-hidden/></summary>{children}</details>
    : <section className="cs-section">{heading}{children}</section>;
}

function WeekHours({ windows, change }: { windows: BookingWindow[]; change: (next: BookingWindow[]) => void }) {
  const t = useT();
  const locale = useLocale();
  const [copy, setCopy] = useState<WeekDay>();
  const [targets, setTargets] = useState<WeekDay[]>([]);
  const names = useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
    return days.map(day => format.format(Date.UTC(2024, 0, day)));
  }, [locale]);
  return <div className="cs-hours">{days.map(day => {
    const rows = windows.filter(row => row.weekday === day);
    const last = rows.at(-1);
    const extra = additionalPeriod(rows);
    function apply() {
      change([...windows.filter(row => !targets.includes(row.weekday)),
        ...targets.flatMap(weekday => rows.map(row => ({ ...row, weekday })))]);
      setCopy(undefined);
    }
    const plus = <IconButton icon={Plus} size="sm" label={t("calendar.schedule.addPeriod")} disabled={!extra}
      onClick={() => { if (extra) change([...windows, { weekday: day, ...extra }]); }}/>;
    return <div role="group" aria-label={names[day - 1]} key={day} className="cs-day">
      <span>{names[day - 1]}</span>
      {!last && <div className="cs-period"><span>{t("calendar.schedule.unavailable")}</span>{plus}</div>}
      {rows.map((row, index) => {
        return <div className="cs-period" key={index}>
          <PeriodFields row={row} change={next => change(windows.map(item => item === row ? { ...row, ...next } : item))}/>
          <IconButton icon={X} size="sm" label={t("calendar.schedule.removePeriod")} onClick={() => change(windows.filter(item => item !== row))}/>
          {row === last && plus}
          {!index && <IconButton icon={Copy} size="sm" label={t("calendar.schedule.copyHours")} aria-expanded={copy === day}
            onClick={() => { setCopy(copy === day ? undefined : day); setTargets([]); }}/>}
        </div>;
      })}
      {copy === day && last && <div className="cs-copy">
        <strong>{t("calendar.schedule.copyHours")}</strong>
        {days.filter(d => d !== day).map(d => <label key={d}><Checkbox checked={targets.includes(d)} onChange={e =>
          setTargets(e.target.checked ? [...targets, d] : targets.filter(item => item !== d))}/>{names[d - 1]}</label>)}
        <Button onClick={() => setCopy(undefined)}>{t("calendar.cancel")}</Button>
        <Button variant="filled" disabled={!targets.length} onClick={apply}>{t("calendar.schedule.apply")}</Button>
      </div>}
    </div>;
  })}</div>;
}

export function ScheduleEditor({ schedule, date, firstDay, zone, calendars, calendar, select, busy, locked, feedback, onClose, onSave }: {
  schedule?: AppointmentSchedule; date: PlainDate; firstDay: WeekDay; zone: string;
  calendars: CalendarView[]; calendar: string; select: (id: string) => void; busy: boolean; locked: boolean;
  feedback: ReactNode; onClose: () => void; onSave: (settings: AppointmentSettings) => void;
}) {
  const t = useT();
  const session = useSession();
  const meetApp = appById("meet");
  const meetAvailable = Boolean(meetApp && meetApp.state !== "planned" && !turnedOff(meetApp, session?.servicesOff));
  const heading = useId(), discard = useId();
  const title = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState(false);
  const [details, setDetails] = useState(false);
  const [preview, setPreview] = useState(false);
  const [windows, setWindows] = useState(() => schedule?.windows ?? days.slice(0, 5).map(weekday => ({ weekday, ...workday })));
  const [adjustments, setAdjustments] = useState(schedule?.adjustments ?? []);
  const [anchor, setAnchor] = useState(date);
  const [questions, setQuestions] = useState(schedule?.questions ?? []);
  const [leads, setLeads] = useState(schedule?.reminderMinutes ?? (schedule ? [] : [1440]));
  const [lines, setLines] = useState(schedule?.descriptionLines);
  const [timeZone, setZone] = useState(schedule?.timeZone ?? zone);
  const zones = useMemo(() => [...new Set([zone, schedule?.timeZone ?? zone, "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])])].sort(), [zone, schedule]);
  const [duration, setDuration] = useState(String(schedule?.durationMinutes ?? 60));
  const [custom, setCustom] = useState(!durations.includes(Number(duration)));
  const [advance, setAdvance] = useState(String(schedule?.advanceDays ?? 60));
  const [lead, setLead] = useState(String(schedule?.minimumLeadMinutes ?? 240));
  const [buffer, setBuffer] = useState(String(schedule?.bufferMinutes ?? 0));
  const [limit, setLimit] = useState(String(schedule?.dailyLimit ?? ""));
  const [host, setHost] = useState(schedule?.hostName ?? "");
  const [invite, setInvite] = useState(schedule?.includeInvitation ?? false);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [details]);
  useEffect(() => {
    const compact = window.matchMedia("(max-width: 960px)");
    const reset = () => setPreview(false);
    compact.addEventListener("change", reset);
    return () => compact.removeEventListener("change", reset);
  }, []);
  function close() {
    if (busy) return;
    if (preview) setPreview(false);
    else if (dirty && !locked) setAsking(true);
    else onClose();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || preview) return;
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "");
    const ordered = [...windows].sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);
    const invalidAdjustment = adjustments.some(({ periods }) => [...periods].sort((a, b) => a.startMinute - b.startMinute)
      .some((row, i, rows) => row.startMinute >= row.endMinute || i > 0 && rows[i - 1].endMinute > row.startMinute));
    if (invalidAdjustment || ordered.some((row, index) => row.startMinute >= row.endMinute ||
      (ordered[index - 1]?.weekday === row.weekday && ordered[index - 1].endMinute > row.startMinute))) {
      setInvalid(true);
      return;
    }
    if (!details) { setDetails(true); return; }
    if (tooLong) return;
    onSave({ title: text("title").trim(), ...(host.trim() && { hostName: host.trim() }), description, timeZone,
      ...(lines?.length && { descriptionLines: lines }), ...(questions.length && { questions }),
      ...(leads.length && { reminderMinutes: leads }), ...(adjustments.length && { adjustments }),
      conferencing: text("conferencing") === "none" ? "none" : "meet", includeInvitation: invite,
      durationMinutes: Number(duration), minimumLeadMinutes: Number(lead), advanceDays: Number(advance), bufferMinutes: Number(buffer),
      ...(limit && { dailyLimit: Number(limit) }), windows: ordered });
  }
  const description = lines ? descriptionText(lines) : schedule?.description ?? "";
  const tooLong = description.length > 8000 || (lines?.length ?? 0) > 500 || lines?.some(line =>
    line.runs.length > 500 || line.runs.some(run => (run.href?.length ?? 0) > 2048));
  const durationLabel = (value: number) => value > 0 && value % 60 === 0
    ? t("calendar.schedule.hours", { count: value / 60 }) : t("calendar.schedule.minutes", { count: value });
  return <Modal className={`cs-editor${preview ? " cs-show-preview" : ""}`} labelledBy={heading} onClose={close} focus={title}>
    <form className="cs-panel" onSubmit={submit} onChange={() => setDirty(true)}>
      <header>
        <h2 id={heading}>{t(schedule ? "calendar.schedule.edit" : "calendar.schedule.create")}</h2>
        <IconButton icon={CalendarDays} className="cs-preview-toggle" label={t("calendar.schedule.preview")} onClick={() => setPreview(true)}/>
        <IconButton icon={X} disabled={busy} label={t("calendar.close")} onClick={close}/>
      </header>
      <div className="cs-scroll" ref={scroll}>
        <TextField inputRef={title} className="cs-title" aria-label={t("calendar.schedule.title")} placeholder={t("calendar.addTitle")}
          name="title" required pattern=".*\S.*" maxLength={1024} disabled={locked} defaultValue={schedule?.title}/>
        <fieldset disabled={locked} hidden={details}>
          <Section icon={Clock3} title={t("calendar.schedule.durationTitle")} hint={t("calendar.schedule.durationHint")}>
            <Select className="cs-duration" aria-label={t("calendar.schedule.durationTitle")} value={custom ? "custom" : duration}
              onChange={e => { setCustom(e.target.value === "custom"); if (e.target.value !== "custom") setDuration(e.target.value); }}>
              {durations.map(value => <option key={value} value={value}>{durationLabel(value)}</option>)}
              <option value="custom">{t("calendar.schedule.custom")}</option>
            </Select>
            {custom && <TextField type="number" aria-label={t("calendar.schedule.duration")} required min={1} max={1440} value={duration} onChange={e => setDuration(e.target.value)}/>}
          </Section>
          <Section icon={CalendarDays} title={t("calendar.schedule.availability")} hint={t("calendar.schedule.weeklyHint")}>
            <WeekHours windows={windows} change={next => { setDirty(true); setInvalid(false); setWindows(next); }}/>
            <label className="cs-zone">{t("calendar.timeZone")}<Select value={timeZone} onChange={e => setZone(e.target.value)}>
              {zones.map(id => <option key={id}>{id}</option>)}</Select></label>
          </Section>
          <Section icon={Clock3} fold title={t("calendar.schedule.range")} hint={t("calendar.schedule.rangeHint", { days: advance, notice: durationLabel(Number(lead)) })}>
            <label>{t("calendar.schedule.advance")}<TextField type="number" required min={0} value={advance} onChange={e => setAdvance(e.target.value)}/></label>
            <label>{t("calendar.schedule.lead")}<TextField type="number" required min={0} value={lead} onChange={e => setLead(e.target.value)}/></label>
          </Section>
          <Section icon={Clock3} title={t("calendar.schedule.adjusted")} hint={t("calendar.schedule.adjustHint")}>
            <AdjustedHours date={anchor} firstDay={firstDay} windows={windows} rows={adjustments} change={(rows, day) => {
              setDirty(true); setInvalid(false); setAdjustments(rows); if (day) setAnchor(day);
            }}/>
          </Section>
          <Section icon={CalendarDays} fold title={t("calendar.schedule.limits")} hint={t("calendar.schedule.limitsHint", { buffer, limit: limit || t("calendar.schedule.noLimit") })}>
            <label>{t("calendar.schedule.buffer")}<TextField type="number" required min={0} max={1440} value={buffer} onChange={e => setBuffer(e.target.value)}/></label>
            <label>{t("calendar.schedule.limit")}<TextField type="number" min={1} value={limit} onChange={e => setLimit(e.target.value)}/></label>
          </Section>
          <Section icon={CalendarDays} fold title={t("calendar.calendar")} hint={calendars.find(row => row.id === calendar)?.name}>
            <Select aria-label={t("calendar.calendar")} value={calendar} disabled={Boolean(schedule)} onChange={event => select(event.target.value)}>
              {calendars.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select>
          </Section>
        </fieldset>
        <fieldset disabled={locked} hidden={!details}>
          <Section icon={Users} title={t("calendar.schedule.identity")} fold hint={host || t("calendar.schedule.hostName")}>
            <TextField aria-label={t("calendar.schedule.hostName")} placeholder={t("calendar.schedule.hostName")} maxLength={120} value={host} onChange={e => setHost(e.target.value)}/>
          </Section>
          <Section icon={Video} title={t("calendar.schedule.conferencing")} hint={t("calendar.schedule.meetingHint")}>
            <Select name="conferencing" aria-label={t("calendar.schedule.conferencing")} defaultValue={schedule?.conferencing ?? (schedule || meetAvailable ? "meet" : "none")}>
              <option value="meet" disabled={!meetAvailable}>{t("calendar.schedule.meet")}</option>
              <option value="none">{t("calendar.schedule.noMeet")}</option>
            </Select>
          </Section>
          <Section icon={AlignLeft} title={t("calendar.schedule.description")} hint={t("calendar.schedule.descriptionHint")}>
            <DescriptionEditor locked={locked} lines={schedule?.descriptionLines} text={schedule?.description}
              change={value => { setLines(value); setDirty(true); }}/>
          </Section>
          <Section icon={Users} fold title={t("calendar.schedule.form")} hint={[t("calendar.schedule.formHint"), ...questions.map(q => q.label)].join(" · ")}>
            <BookingQuestions questions={questions} change={items => { setDirty(true); setQuestions(items); }}/>
          </Section>
          <Section icon={Mail} fold title={t("calendar.schedule.confirmations")}
            hint={[t(invite ? "calendar.schedule.invite" : "calendar.schedule.text"), leads.length ? t("calendar.schedule.emailReminder") : ""].filter(Boolean).join(" · ")}>
            <Select aria-label={t("calendar.schedule.mail")} value={invite ? "invite" : "text"} onChange={e => setInvite(e.target.value === "invite")}>
              <option value="text">{t("calendar.schedule.text")}</option><option value="invite">{t("calendar.schedule.invite")}</option>
            </Select>
            <BookingReminders leads={leads} change={items => { setDirty(true); setLeads(items); }}/>
          </Section>
        </fieldset>
      </div>
      <div className="cs-feedback">{details && tooLong && <p role="alert">{t("calendar.schedule.longDescription")}</p>}{invalid && <p role="alert">{t("calendar.schedule.invalid")}</p>}{feedback}</div>
      <footer>
        {details && <Button variant="outlined" disabled={locked} onClick={() => setDetails(false)}>{t("calendar.schedule.back")}</Button>}
        <Button variant="filled" type="submit" disabled={locked}>{t(!details ? "calendar.schedule.next" : schedule?.publicId ? "calendar.schedule.savePublic" : "calendar.schedule.saveDraft")}</Button>
      </footer>
    </form>
    <SchedulePreview anchor={anchor} setAnchor={setAnchor} adjustments={adjustments} firstDay={firstDay} zone={timeZone} windows={windows} calendar={calendar} duration={Number(duration)}
      expanded={preview} onBack={() => setPreview(false)}/>
    {asking && <Modal className="cs-discard" labelledBy={discard} onClose={() => setAsking(false)}>
      <h2 id={discard}>{t("calendar.schedule.discardQuestion")}</h2>
      <div className="dialog-actions"><Button onClick={() => setAsking(false)}>{t("calendar.cancel")}</Button>
        <Button variant="filled" onClick={onClose}>{t("calendar.schedule.discard")}</Button></div>
    </Modal>}
  </Modal>;
}
