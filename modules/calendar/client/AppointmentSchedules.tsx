import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { Select } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { X } from "@open-workspace/client-core/ui/icons";
import type { AppointmentSchedule, AppointmentSettings, BookingWindow } from "@open-workspace/calendar-contracts/booking";
import type { WeekDay } from "@open-workspace/core/localization";
import type { CalendarView } from "./api";
import { bookingRequestId } from "./booking-request";

const days: WeekDay[] = [1, 2, 3, 4, 5, 6, 7];
const workday = { startMinute: 9 * 60, endMinute: 17 * 60 };
const period = (minutes: number) => [Math.floor(minutes % 1440 / 60), minutes % 60].map(part => String(part).padStart(2, "0")).join(":");
const minutes = (clock: string) => {
  const [h, m] = clock.split(":").map(Number);
  return h * 60 + m;
};

type View = "list" | "new" | AppointmentSchedule;
type Action = "create" | "update" | "publish" | "withdraw";
const publicPage = (id: string) => new URL(`/#/bookings/${encodeURIComponent(id)}`, location.origin).href;

export function AppointmentSchedules({ calendars, zone, create, onClose }: {
  calendars: CalendarView[]; zone: string; create?: boolean; onClose: () => void;
}) {
  const t = useT();
  const heading = useId();
  const [calendar, select] = useState(() => (calendars.find(item => item.primary) ?? calendars[0]).id);
  const [view, show] = useState<View>(create ? "new" : "list");
  const [rows, setRows] = useState<AppointmentSchedule[]>();
  const [revision, reload] = useState(0);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [copied, setCopied] = useState<string>();
  async function copyLink(id: string) {
    setProblem("");
    try { await navigator.clipboard.writeText(publicPage(id)); setCopied(id); }
    catch { setCopied(undefined); setProblem(t("calendar.schedule.copyFailed")); }
  }
  const [withdrawing, withdraw] = useState<string>();
  const pending = useRef<{ fingerprint: string; key: string; action: Action; input: object }>(undefined);
  const [uncertain, setUncertain] = useState(false);
  useEffect(() => {
    if (view !== "list") return;
    let active = true;
    setRows(undefined);
    void callCapability<AppointmentSchedule[]>("calendar.appointment.list", { calendar }).then(answer => {
      if (active) setRows(answer);
    }, (error: Error) => { if (active) setProblem(error.message); });
    return () => { active = false; };
  }, [view, calendar, revision]);

  function list() {
    pending.current = undefined;
    setCopied(undefined);
    setUncertain(false);
    withdraw(undefined);
    setProblem("");
    setStale(false);
    setRows(undefined);
    reload(value => value + 1);
    show("list");
  }

  async function open(item: AppointmentSchedule) {
    setBusy(true);
    setProblem("");
    try { show(await callCapability<AppointmentSchedule>("calendar.appointment.get", { calendar, id: item.id })); }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function change(action: Action, input: object) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    const body = JSON.stringify([action, input]);
    if (pending.current?.fingerprint !== body) pending.current = { fingerprint: body, key: bookingRequestId(), action, input };
    try {
      await callCapability<AppointmentSchedule>(`calendar.appointment.${action}`, input, { idempotencyKey: pending.current.key });
      list();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      if (error instanceof CapabilityRefusal && error.code === "conflict") { setUncertain(false); setStale(true); }
      else if (!(error instanceof CapabilityRefusal) || error.code === "internal" || error.code === "unavailable") setUncertain(true);
      else setUncertain(false);
    } finally { setBusy(false); }
  }

  const current = typeof view === "object" ? view : undefined;
  const locked = busy || stale || uncertain;
  return <Modal className="cal-schedules" labelledBy={heading} onClose={() => { if (!busy) onClose(); }}>
    <header><h2 id={heading}>{t(view === "list" ? "calendar.schedule.pages" : current ? "calendar.schedule.edit" : "calendar.schedule.create")}</h2>
      <button className="cal-round" type="button" disabled={busy} onClick={onClose} aria-label={t("calendar.close")}><X size={20}/></button></header>
    <div className="cal-schedules-body">
      <label>{t("calendar.calendar")}<select value={calendar} disabled={locked || Boolean(current)} onChange={event => {
        setRows(undefined); setProblem(""); setStale(false); withdraw(undefined); select(event.target.value);
      }}>{calendars.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      {problem && <p role="alert">{problem}</p>}
      {uncertain && <button className="cal-filled" type="button" disabled={busy} onClick={() => {
        const attempt = pending.current;
        if (attempt) void change(attempt.action, attempt.input);
      }}>{t("calendar.schedule.retry")}</button>}
      {(stale || uncertain || view === "list" && problem && !rows) && <button className="cal-text-button" type="button" disabled={busy} onClick={list}>{t("calendar.schedule.refresh")}</button>}
      {view === "list" ? <>
        {!rows && !problem && <p role="status">{t("calendar.schedule.loading")}</p>}
        {rows?.length === 0 && <p>{t("calendar.schedule.empty")}</p>}
        <ul className="cal-schedule-list">{rows?.map(row => <li key={row.id}>
          <div><strong>{row.title}</strong><span>{t(row.publicId ? "calendar.schedule.published" : "calendar.schedule.draft")}</span></div>
          {row.publicId && <label>{t("calendar.schedule.shareLink")}<TextField type="url" readOnly value={publicPage(row.publicId)}
            onFocus={event => event.currentTarget.select()}/></label>}
          {!row.publicId && !row.windows.length && <p>{t("calendar.schedule.needsPeriod")}</p>}
          <div className="cal-schedule-actions">
            <button type="button" className="cal-text-button" disabled={locked} onClick={() => void open(row)}>{t("calendar.schedule.edit")}</button>
            {row.publicId ? <><button type="button" className="cal-text-button" disabled={locked} onClick={() => void copyLink(row.publicId!)}>
                {t(copied === row.publicId ? "calendar.schedule.copied" : "calendar.schedule.copy")}
              </button>
              <a href={publicPage(row.publicId)} target="_blank" rel="noreferrer">{t("calendar.schedule.open")}</a>
              <button type="button" className="cal-text-button" disabled={locked} onClick={() => withdraw(row.id)}>{t("calendar.schedule.withdraw")}</button></>
              : <button type="button" className="cal-filled" disabled={locked || !row.windows.length} onClick={() => void change("publish", { calendar, id: row.id, expectedVersion: row.version })}>{t("calendar.schedule.publish")}</button>}
          </div>
          {withdrawing === row.id && <div className="cal-schedule-withdraw"><p>{t("calendar.schedule.withdrawNote")}</p>
            <button type="button" className="cal-text-button" disabled={busy} onClick={() => withdraw(undefined)}>{t("calendar.cancel")}</button>
            <button type="button" className="cal-filled" disabled={locked} onClick={() => void change("withdraw", { calendar, id: row.id, expectedVersion: row.version })}>{t("calendar.schedule.confirmWithdraw")}</button></div>}
        </li>)}</ul>
        <button type="button" className="cal-filled" disabled={locked} onClick={() => { setProblem(""); setStale(false); withdraw(undefined); show("new"); }}>{t("calendar.schedule.create")}</button>
      </> : <ScheduleForm key={current?.id ?? "new"} schedule={current} zone={zone} busy={locked} onCancel={list}
        onSave={settings => void change(current ? "update" : "create", { calendar, ...(current && { id: current.id, expectedVersion: current.version }), settings })}/>}
    </div>
  </Modal>;
}

function ScheduleForm({ schedule, zone, busy, onSave, onCancel }: {
  schedule?: AppointmentSchedule; zone: string; busy: boolean; onSave: (settings: AppointmentSettings) => void; onCancel: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const session = useSession();
  const meetApp = appById("meet");
  const meetAvailable = Boolean(meetApp && meetApp.state !== "planned" && !turnedOff(meetApp, session?.servicesOff));
  const [windows, setWindows] = useState(() => (schedule?.windows ?? days.slice(0, 5).map(weekday => ({ weekday, ...workday }))).map((w, key) => ({ ...w, key })));
  const nextKey = useRef(windows.length);
  const zoneId = schedule?.timeZone ?? zone;
  const zones = useMemo(() => [...new Set([zoneId, "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])])].sort(), [zoneId]);
  const weekdays = useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
    // January 1, 2024 is a Monday, the first ISO weekday.
    return days.map(day => format.format(Date.UTC(2024, 0, day)));
  }, [locale]);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "");
    const number = (name: string) => Number(text(name));
    onSave({ title: text("title").trim(), ...(text("hostName").trim() && { hostName: text("hostName").trim() }), description: text("description"), timeZone: text("timeZone"),
      conferencing: text("conferencing") === "none" ? "none" : "meet", includeInvitation: text("invitation") === "invite",
      durationMinutes: number("durationMinutes"), minimumLeadMinutes: number("minimumLeadMinutes"), advanceDays: number("advanceDays"), bufferMinutes: number("bufferMinutes"),
      ...(text("dailyLimit") && { dailyLimit: number("dailyLimit") }), windows: windows.map(({ key }) => ({
        weekday: number(`day-${key}`) as WeekDay, startMinute: minutes(text(`start-${key}`)), endMinute: minutes(text(`end-${key}`)) || 1440,
      })) });
  }
  function addWindow() {
    const available: BookingWindow = { weekday: 1, ...workday };
    setWindows([...windows, { ...available, key: nextKey.current++ }]);
  }
  return <form onSubmit={save}><fieldset className="cal-schedule-edit-fields" disabled={busy}>
    <label>{t("calendar.schedule.title")}<input name="title" required maxLength={1024} defaultValue={schedule?.title}/></label>
    <label>{t("calendar.schedule.hostName")}<TextField name="hostName" maxLength={120} defaultValue={schedule?.hostName}/></label>
    <div className="cal-schedule-fields">
      <label>{t("calendar.schedule.conferencing")}<Select name="conferencing" defaultValue={schedule?.conferencing ?? (schedule || meetAvailable ? "meet" : "none")}>
        <option value="meet" disabled={!meetAvailable}>{t("calendar.schedule.meet")}</option><option value="none">{t("calendar.schedule.noMeet")}</option>
      </Select></label>
      <label>{t("calendar.schedule.mail")}<Select name="invitation" defaultValue={schedule?.includeInvitation ? "invite" : "text"}>
        <option value="text">{t("calendar.schedule.text")}</option><option value="invite">{t("calendar.schedule.invite")}</option>
      </Select></label>
    </div>
    <label>{t("calendar.addDescription")}<textarea name="description" maxLength={8000} rows={2} defaultValue={schedule?.description}/></label>
    <div className="cal-schedule-fields"><label>{t("calendar.timeZone")}<select name="timeZone" defaultValue={zoneId}>{zones.map(id => <option key={id}>{id}</option>)}</select></label>
      <label>{t("calendar.schedule.duration")}<input type="number" name="durationMinutes" required min={1} max={1440} defaultValue={schedule?.durationMinutes ?? 60}/></label></div>
    <fieldset><legend>{t("calendar.schedule.availability")}</legend>
      {windows.map(row => <div key={row.key} className="cal-schedule-period">
        <label>{t("calendar.schedule.day")}<select name={`day-${row.key}`} defaultValue={row.weekday}>{days.map(day => <option key={day} value={day}>{weekdays[day - 1]}</option>)}</select></label>
        <label>{t("calendar.schedule.from")}<input type="time" required name={`start-${row.key}`} defaultValue={period(row.startMinute)}/></label>
        <label>{t("calendar.schedule.until")}<input type="time" required name={`end-${row.key}`} defaultValue={period(row.endMinute)}/></label>
        <button className="cal-round" type="button" aria-label={t("calendar.schedule.removePeriod")} onClick={() => setWindows(windows.filter(item => item.key !== row.key))}><X size={18}/></button></div>)}
      <button className="cal-text-button" type="button" onClick={addWindow}>{t("calendar.schedule.addPeriod")}</button>
    </fieldset>
    <div className="cal-schedule-fields">
      <label>{t("calendar.schedule.lead")}<input type="number" required min={0} name="minimumLeadMinutes" defaultValue={schedule?.minimumLeadMinutes ?? 240}/></label>
      <label>{t("calendar.schedule.advance")}<input type="number" required min={0} name="advanceDays" defaultValue={schedule?.advanceDays ?? 60}/></label>
      <label>{t("calendar.schedule.buffer")}<input type="number" required min={0} max={1440} name="bufferMinutes" defaultValue={schedule?.bufferMinutes ?? 0}/></label>
      <label>{t("calendar.schedule.limit")}<input type="number" min={1} name="dailyLimit" defaultValue={schedule?.dailyLimit}/></label>
    </div>
    <div className="cal-dialog-actions"><button className="cal-text-button" type="button" disabled={busy} onClick={onCancel}>{t("calendar.cancel")}</button>
      <button className="cal-filled" type="submit" disabled={busy}>{t(schedule?.publicId ? "calendar.schedule.savePublic" : "calendar.schedule.saveDraft")}</button></div>
  </fieldset></form>;
}
