import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone } from "@open-workspace/client-core/localization";
import { API } from "@open-workspace/core/api";
import { addDays, createTimeService, isPlainDate } from "@open-workspace/intl/time";
import type { AppointmentSlot, BookingChallengePayload, GuestBookingInput, GuestBookingReceipt, ManagedBooking, PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { appointmentIdSchema } from "@open-workspace/calendar-contracts/booking";
import { BookingManagement, Receipt } from "./BookingManagement";
import { bookingRequestId } from "./booking-request";
import { appointmentTime } from "./format";
import "./booking.css";

const time = createTimeService();
const publicId = new RegExp(appointmentIdSchema.pattern);
const endpoint = `${API}/bookings`;

async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal,
    ...(body !== undefined && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  if (!response.ok) throw response.status;
  return response.json();
}

const manageGuest = (action: "get" | "cancel", token: string, signal?: AbortSignal) =>
  request<ManagedBooking>(`${endpoint}/manage/${action}`, { token }, signal);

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
  const [challenge, setChallenge] = useState<BookingChallengePayload>();
  const [challengeAnswer, setChallengeAnswer] = useState("");
  const [challengeRefresh, setChallengeRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [receipt, setReceipt] = useState<GuestBookingReceipt>();
  const proposed = useRef<GuestBookingInput>(undefined);
  const failure = (status?: number) => t(
    status === 404 ? "calendar.booking.unavailable" : status === 429 ? "calendar.booking.rateLimited" : "calendar.booking.failed",
  );
  useEffect(() => {
    const controller = new AbortController();
    void request<PublicAppointmentPage>(`${endpoint}/${id}?${query}`, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) setAnswer({ query, page });
    }, reason => { if (!controller.signal.aborted) setAnswer({ query, error: Number(reason) || 503 }); });
    return () => controller.abort();
  }, [id, query, refresh]);
  useEffect(() => {
    if (!slot) { setChallenge(undefined); setChallengeAnswer(""); return; }
    const controller = new AbortController();
    setChallenge(undefined);
    setChallengeAnswer("");
    void request<BookingChallengePayload>(`${endpoint}/${id}/challenge`, {}, controller.signal).then(loaded => {
      if (!controller.signal.aborted) setChallenge(loaded);
    }, reason => {
      if (!controller.signal.aborted) setNotice(failure(Number(reason) || 503));
    });
    return () => controller.abort();
  }, [id, slot, challengeRefresh]);
  function reload() { setAnswer(undefined); setRefresh(count => count + 1); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!slot || !page || pending) return;
    const guest = name.trim(), address = email.trim(), answerText = challengeAnswer.trim();
    if (!guest || !address || !challenge || !answerText) { setNotice(t("calendar.booking.details")); return; }
    const submission = { nonce: challenge.nonce, token: challenge.token, answer: answerText };
    if (proposed.current?.expectedVersion !== page.version || proposed.current.start !== slot.start || proposed.current.name !== guest || proposed.current.email !== address) {
      proposed.current = { expectedVersion: page.version, start: slot.start, name: guest, email: address, requestId: bookingRequestId(), challenge: submission };
    } else {
      proposed.current = { ...proposed.current, challenge: submission };
    }
    setPending(true); setNotice("");
    try { setReceipt(await request<GuestBookingReceipt>(`${endpoint}/${id}`, proposed.current)); }
    catch (reason) {
      if (reason === 409) { choose(undefined); setNotice(t("calendar.booking.taken")); reload(); }
      else if (reason === 404) { choose(undefined); setNotice(""); setAnswer({ query, error: 404 }); }
      else if (reason === 429) { setNotice(t("calendar.booking.rateLimited")); }
      else if (reason === 400) { setNotice(t("calendar.booking.details")); setChallengeRefresh(count => count + 1); }
      else setNotice(failure());
    } finally { setPending(false); }
  }
  if (receipt) return <section className="cb-panel" aria-live="polite"><h1>{t("calendar.booking.confirmed")}</h1>
    <Receipt booking={receipt} zone={zone}/><p>{t("calendar.booking.sent", { email: proposed.current?.email ?? email })}</p></section>;
  return <section className="cb-panel"><h1>{page?.title ?? t("calendar.booking.page")}</h1>
    {page?.description && <p className="cb-description">{page.description}</p>}
    {page && <p>{t("calendar.booking.minutes", { count: page.durationMinutes })}</p>}
    {notice && <p role="alert">{notice}</p>}
    {slot ? <form onSubmit={event => void submit(event)}><h2>{appointmentTime(slot, zone, locale, true)}</h2>
      <label>{t("calendar.booking.name")}<input autoFocus autoComplete="name" required maxLength={200} disabled={pending} value={name} onChange={e => setName(e.target.value)}/></label>
      <label>{t("calendar.booking.email")}<input type="email" autoComplete="email" required maxLength={254} disabled={pending} value={email} onChange={e => setEmail(e.target.value)}/></label>
      <label>{challenge ? t("calendar.booking.verification", { prompt: challenge.prompt }) : t("calendar.booking.verificationLoading")}
        <input inputMode="numeric" autoComplete="off" required maxLength={32} disabled={pending || !challenge} value={challengeAnswer} onChange={e => setChallengeAnswer(e.target.value)}/></label>
      <div className="cb-actions"><button type="button" disabled={pending} onClick={() => { choose(undefined); setNotice(""); }}>{t("calendar.booking.back")}</button>
        <button className="cb-primary" type="submit" disabled={pending || !challenge}>{t("calendar.booking.book")}</button></div>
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
        : page.slots.length ? <div className="cb-slots">{page.slots.map(entry => <button key={entry.start} onClick={() => { choose(entry); setNotice(""); }}>{appointmentTime(entry, zone, locale)}</button>)}</div>
        : <p role="status">{t("calendar.booking.empty")}</p>}
    </>}
  </section>;
}

export default function GuestBooking({ route }: { route: string }) {
  const t = useT();
  useEffect(() => { document.title = t("calendar.booking.page"); }, [t]);
  const parts = route.split("/").slice(2);
  return <main className="cb-guest">{parts.length === 1 && publicId.test(parts[0]) ? <Available id={parts[0]}/>
    : parts.length === 2 && parts[0] === "manage" && /^[A-Za-z0-9_-]{43}$/.test(parts[1]) ? <BookingManagement key={parts[1]} reference={parts[1]} request={manageGuest}/>
    : <section className="cb-panel"><h1>{t("calendar.booking.unavailable")}</h1></section>}</main>;
}
