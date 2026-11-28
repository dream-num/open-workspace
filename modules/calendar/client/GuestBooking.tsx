import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone } from "@open-workspace/client-core/localization";
import { API } from "@open-workspace/core/api";
import { addDays, createTimeService, isPlainDate } from "@open-workspace/intl/time";
import type { AppointmentSlot, GuestBookingInput, GuestBookingReceipt, ManagedBooking, PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { appointmentIdSchema } from "@open-workspace/calendar-contracts/booking";
import "./booking.css";

const time = createTimeService();
const publicId = new RegExp(appointmentIdSchema.pattern);
const endpoint = `${API}/bookings`;

function guestRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Browsers also provide random bytes on a private network address served over HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal,
    ...(body !== undefined && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  if (!response.ok) throw response.status;
  return response.json();
}

function times(slot: AppointmentSlot, zone: string, locale: string, date = false) {
  const formatter = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "numeric", minute: "2-digit", timeZoneName: "short",
    ...(date && { month: "short", day: "numeric", year: "numeric" }) });
  return formatter.formatRange(new Date(slot.start), new Date(slot.end));
}

function Receipt({ booking, zone }: { booking: GuestBookingReceipt; zone: string }) {
  const locale = useLocale();
  return <><h2>{booking.title}</h2><p>{times(booking, zone, locale, true)}</p></>;
}

function Manage({ token }: { token: string }) {
  const t = useT();
  const [booking, setBooking] = useState<ManagedBooking>();
  const [error, setError] = useState<number>();
  const [attempt, retry] = useState(0);
  const [confirming, confirm] = useState(false);
  const [saving, save] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(undefined);
    void request<ManagedBooking>(`${endpoint}/manage/get`, { token }, controller.signal).then(setBooking, reason => {
      if (!controller.signal.aborted) setError(Number(reason) || 503);
    });
    return () => controller.abort();
  }, [token, attempt]);
  async function cancel() {
    save(true);
    setError(undefined);
    try { setBooking(await request<ManagedBooking>(`${endpoint}/manage/cancel`, { token })); confirm(false); }
    catch (reason) { setError(Number(reason) || 503); }
    finally { save(false); }
  }
  return <section className="cb-panel"><h1>{t(booking?.cancelled ? "calendar.booking.cancelled" : "calendar.booking.manage")}</h1>
    {error && <p role="alert">{t(error === 404 ? "calendar.booking.unavailable" : "calendar.booking.failed")}</p>}
    {booking ? <><Receipt booking={booking} zone={deviceTimeZone()}/>{!booking.cancelled && <>
      {confirming ? <div className="cb-actions"><button autoFocus disabled={saving} onClick={() => confirm(false)}>{t("calendar.booking.keep")}</button>
        <button disabled={saving} onClick={() => void cancel()}>{t("calendar.booking.confirmCancel")}</button></div>
        : <button onClick={() => confirm(true)}>{t("calendar.booking.cancelAppointment")}</button>}
    </>}</> : error ? (error !== 404 && <button onClick={() => retry(attempt + 1)}>{t("calendar.booking.retry")}</button>) : <p role="status">{t("calendar.booking.loading")}</p>}
  </section>;
}

function Available({ id }: { id: string }) {
  const t = useT(), locale = useLocale();
  const [zone, setZone] = useState(deviceTimeZone);
  const [date, setDate] = useState(() => time.today(zone));
  const zones = useMemo(() => [...new Set([zone, "UTC", ...(Intl.supportedValuesOf?.("timeZone") ?? [])])].sort(), [zone]);
  const [refresh, setRefresh] = useState(0);
  const query = new URLSearchParams({ date, timeZone: zone }).toString();
  const [answer, setAnswer] = useState<{ query: string; page?: PublicAppointmentPage; error?: number }>();
  const page = answer?.query === query ? answer?.page : undefined;
  const error = answer?.query === query ? answer?.error : undefined;
  const [slot, choose] = useState<AppointmentSlot>();
  const [name, setName] = useState(""), [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [receipt, setReceipt] = useState<GuestBookingReceipt>();
  const proposed = useRef<GuestBookingInput>(undefined);
  const failure = (status?: number) => t(status === 404 ? "calendar.booking.unavailable" : "calendar.booking.failed");
  useEffect(() => {
    const controller = new AbortController();
    void request<PublicAppointmentPage>(`${endpoint}/${id}?${query}`, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) setAnswer({ query, page });
    }, reason => { if (!controller.signal.aborted) setAnswer({ query, error: Number(reason) || 503 }); });
    return () => controller.abort();
  }, [id, query, refresh]);
  function reload() { setAnswer(undefined); setRefresh(count => count + 1); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!slot || pending) return;
    const guest = name.trim(), address = email.trim();
    if (!guest || !address) { setNotice(t("calendar.booking.details")); return; }
    if (proposed.current?.start !== slot.start || proposed.current.name !== guest || proposed.current.email !== address) {
      proposed.current = { start: slot.start, name: guest, email: address, requestId: guestRequestId() };
    }
    setPending(true); setNotice("");
    try { setReceipt(await request<GuestBookingReceipt>(`${endpoint}/${id}`, proposed.current)); }
    catch (reason) {
      if (reason === 409) { choose(undefined); setNotice(t("calendar.booking.taken")); reload(); }
      else if (reason === 404) { choose(undefined); setNotice(""); setAnswer({ query, error: 404 }); }
      else setNotice(reason === 400 ? t("calendar.booking.details") : failure());
    } finally { setPending(false); }
  }
  if (receipt) return <section className="cb-panel" aria-live="polite"><h1>{t("calendar.booking.confirmed")}</h1>
    <Receipt booking={receipt} zone={zone}/><p>{t("calendar.booking.sent", { email: proposed.current?.email ?? email })}</p></section>;
  return <section className="cb-panel"><h1>{page?.title ?? t("calendar.booking.page")}</h1>
    {page?.description && <p className="cb-description">{page.description}</p>}
    {page && <p>{t("calendar.booking.minutes", { count: page.durationMinutes })}</p>}
    {notice && <p role="alert">{notice}</p>}
    {slot ? <form onSubmit={event => void submit(event)}><h2>{times(slot, zone, locale, true)}</h2>
      <label>{t("calendar.booking.name")}<input autoFocus autoComplete="name" required maxLength={200} disabled={pending} value={name} onChange={e => setName(e.target.value)}/></label>
      <label>{t("calendar.booking.email")}<input type="email" autoComplete="email" required maxLength={254} disabled={pending} value={email} onChange={e => setEmail(e.target.value)}/></label>
      <div className="cb-actions"><button type="button" disabled={pending} onClick={() => { choose(undefined); setNotice(""); }}>{t("calendar.booking.back")}</button>
        <button className="cb-primary" type="submit" disabled={pending}>{t("calendar.booking.book")}</button></div>
    </form> : error === 404 ? <p role="alert">{failure(error)}</p> : <>
      <div className="cb-settings"><label>{t("calendar.booking.date")}<input type="date" value={date} onChange={e => {
        if (isPlainDate(e.target.value)) { setDate(e.target.value); setNotice(""); }
      }}/></label>
      <label>{t("calendar.timeZone")}<select value={zone} onChange={e => { setZone(e.target.value); setNotice(""); }}>
        {zones.map(value => <option key={value}>{value}</option>)}
      </select></label></div>
      <div className="cb-actions"><button onClick={() => { setDate(addDays(date, -1)); setNotice(""); }}>{t("calendar.previous.day")}</button>
        <button onClick={() => { setDate(addDays(date, 1)); setNotice(""); }}>{t("calendar.next.day")}</button></div>
      <h2>{t("calendar.booking.times")}</h2>
      {error ? <><p role="alert">{failure(error)}</p><button onClick={reload}>{t("calendar.booking.retry")}</button></> : !page ? <p role="status">{t("calendar.booking.loading")}</p>
        : page.slots.length ? <div className="cb-slots">{page.slots.map(entry => <button key={entry.start} onClick={() => { choose(entry); setNotice(""); }}>{times(entry, zone, locale)}</button>)}</div>
        : <p role="status">{t("calendar.booking.empty")}</p>}
    </>}
  </section>;
}

export default function GuestBooking({ route }: { route: string }) {
  const t = useT();
  useEffect(() => { document.title = t("calendar.booking.page"); }, [t]);
  const parts = route.split("/").slice(2);
  return <main className="cb-guest">{parts.length === 1 && publicId.test(parts[0]) ? <Available id={parts[0]}/>
    : parts.length === 2 && parts[0] === "manage" && /^[A-Za-z0-9_-]{43}$/.test(parts[1]) ? <Manage token={parts[1]}/>
    : <section className="cb-panel"><h1>{t("calendar.booking.unavailable")}</h1></section>}</main>;
}
