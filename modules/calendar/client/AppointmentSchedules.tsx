import { useEffect, useId, useRef, useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { hasAvailability, type AppointmentSchedule } from "@open-workspace/calendar-contracts/booking";
import type { PlainDate, WeekDay } from "@open-workspace/core/localization";
import type { CalendarView } from "./api";
import { ScheduleEditor } from "./ScheduleEditor";
import { bookingRequestId } from "./booking-request";

type View = "list" | "new" | AppointmentSchedule;
type Action = "create" | "update" | "publish" | "withdraw";
const publicPage = (id: string) => new URL(`/#/bookings/${encodeURIComponent(id)}`, location.origin).href;

export function AppointmentSchedules({ calendars, zone, date, firstDay, create, onClose }: {
  calendars: CalendarView[]; zone: string; date: PlainDate; firstDay: WeekDay; create?: boolean; onClose: () => void;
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
  const feedback = <>
    {problem && <p role="alert">{problem}</p>}
    {uncertain && <button className="cal-filled" type="button" disabled={busy} onClick={() => {
      const attempt = pending.current;
      if (attempt) void change(attempt.action, attempt.input);
    }}>{t("calendar.schedule.retry")}</button>}
    {(stale || uncertain || view === "list" && problem && !rows) && <button className="cal-text-button" type="button" disabled={busy} onClick={list}>{t("calendar.schedule.refresh")}</button>}
  </>;
  if (view !== "list") return <ScheduleEditor key={current?.id ?? "new"} schedule={current} zone={zone} date={date} firstDay={firstDay}
    calendars={calendars} calendar={calendar} select={select} locked={locked} busy={busy} feedback={feedback}
    onClose={onClose} onSave={settings => void change(current ? "update" : "create", {
      calendar, ...(current && { id: current.id, expectedVersion: current.version }), settings,
    })}/>;

  return <Modal className="cal-schedules" labelledBy={heading} onClose={() => { if (!busy) onClose(); }}>
    <header><h2 id={heading}>{t("calendar.schedule.pages")}</h2>
      <button className="cal-round" type="button" disabled={busy} onClick={onClose} aria-label={t("calendar.close")}><X size={20}/></button></header>
    <div className="cal-schedules-body">
      <label>{t("calendar.calendar")}<SelectControl value={calendar} disabled={locked} onChange={event => {
        setRows(undefined); setProblem(""); setStale(false); withdraw(undefined); select(event.target.value);
      }}>{calendars.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</SelectControl></label>
      {feedback}
      {!rows && !problem && <LoadingBar label={t("calendar.schedule.loading")}/>}
      {rows?.length === 0 && <p>{t("calendar.schedule.empty")}</p>}
      <ul className="cal-schedule-list">{rows?.map(row => <li key={row.id}>
        <div><strong>{row.title}</strong><span>{t(row.publicId ? "calendar.schedule.published" : "calendar.schedule.draft")}</span></div>
        {row.publicId && <label>{t("calendar.schedule.shareLink")}<TextField type="url" readOnly value={publicPage(row.publicId)}
          onFocus={event => event.currentTarget.select()}/></label>}
        {!row.publicId && !hasAvailability(row) && <p>{t("calendar.schedule.needsPeriod")}</p>}
        <div className="cal-schedule-actions">
          <button type="button" className="cal-text-button" disabled={locked} onClick={() => void open(row)}>{t("calendar.schedule.edit")}</button>
          {row.publicId ? <><button type="button" className="cal-text-button" disabled={locked} onClick={() => void copyLink(row.publicId!)}>
              {t(copied === row.publicId ? "calendar.schedule.copied" : "calendar.schedule.copy")}
            </button>
            <a href={publicPage(row.publicId)} target="_blank" rel="noreferrer">{t("calendar.schedule.open")}</a>
            <button type="button" className="cal-text-button" disabled={locked} onClick={() => withdraw(row.id)}>{t("calendar.schedule.withdraw")}</button></>
            : <button type="button" className="cal-filled" disabled={locked || !hasAvailability(row)} onClick={() => void change("publish", { calendar, id: row.id, expectedVersion: row.version })}>{t("calendar.schedule.publish")}</button>}
        </div>
        {withdrawing === row.id && <div className="cal-schedule-withdraw"><p>{t("calendar.schedule.withdrawNote")}</p>
          <button type="button" className="cal-text-button" disabled={busy} onClick={() => withdraw(undefined)}>{t("calendar.cancel")}</button>
          <button type="button" className="cal-filled" disabled={locked} onClick={() => void change("withdraw", { calendar, id: row.id, expectedVersion: row.version })}>{t("calendar.schedule.confirmWithdraw")}</button></div>}
      </li>)}</ul>
      <button type="button" className="cal-filled" disabled={locked} onClick={() => { setProblem(""); setStale(false); withdraw(undefined); show("new"); }}>{t("calendar.schedule.create")}</button>
    </div>
  </Modal>;
}
