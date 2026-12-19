import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { deviceTimeZone } from "@open-workspace/client-core/localization";
import { Modal } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Clock3, Users, Video } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { API } from "@open-workspace/core/api";
import { addDays, createTimeService } from "@open-workspace/intl/time";
import type { AppointmentSlot, BookingChallengePayload, GuestBookingInput, GuestBookingReceipt, ManagedBooking, PublicAppointmentPage } from "@open-workspace/calendar-contracts/booking";
import { appointmentIdSchema } from "@open-workspace/calendar-contracts/booking";
import { BookingConfirmation, BookingManagement } from "./BookingManagement";
import { bookingRequestId } from "./booking-request";
import { BookingDescription } from "./BookingDescription";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { BookingGrid, gridStart } from "./BookingGrid";
import { bookingSummary, bookingZone } from "./format";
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
  const query = new URLSearchParams({ date, timeZone: zone, gridStart: gridStart(date) }).toString();
  const [answer, setAnswer] = useState<{ query: string; page?: PublicAppointmentPage; error?: number }>();
  const page = answer?.query === query ? answer?.page : undefined;
  const error = answer?.query === query ? answer?.error : undefined;
  useEffect(() => { document.title = page?.title ?? t("calendar.booking.page"); }, [page?.title, t]);
  const [slot, choose] = useState<AppointmentSlot>();
  const [first, setFirst] = useState(""), [last, setLast] = useState(""), [email, setEmail] = useState("");
  const answerVersion = useRef<number>(undefined);
  const [responses, setResponses] = useState(() => new Map<string, string>());
  const [searchFrom, setSearchFrom] = useState<string>();
  const [exhausted, setExhausted] = useState(false);
  const firstField = useRef<HTMLInputElement>(null);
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
      if (controller.signal.aborted) return;
      // The organizer can reuse a question ID with a different prompt in a later revision.
      if (answerVersion.current !== page.version) {
        answerVersion.current = page.version;
        setResponses(new Map());
      }
      setAnswer({ query, page });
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
  function navigate(day: string) {
    setSearchFrom(undefined);
    setExhausted(false);
    setNotice("");
    setDate(day);
  }
  useEffect(() => {
    if (!searchFrom || !page) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function findNext(start: string, current: PublicAppointmentPage) {
      const limit = addDays(start, 365);
      let found = current.availableDates?.find(day => day >= start);
      for (let from = addDays(gridStart(current.date), 42); !found && from < limit; from = addDays(from, 42)) {
        const params = new URLSearchParams({ date: from, timeZone: zone, gridStart: from });
        const next = await request<PublicAppointmentPage>(`${endpoint}/${id}?${params}`, undefined, signal);
        if (signal.aborted) return;
        found = next.availableDates?.find(day => day >= start && day < limit);
      }
      if (found) navigate(found);
      else { setSearchFrom(undefined); setExhausted(true); }
    }
    void findNext(searchFrom, page).catch(reason => {
      if (!signal.aborted) { setSearchFrom(undefined); setNotice(failure(Number(reason) || 503)); }
    });
    return () => controller.abort();
  }, [id, page, searchFrom, zone]);
  function reload() { setAnswer(undefined); setRefresh(count => count + 1); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!slot || !page || pending) return;
    const guest = [first.trim(), last.trim()].join(" "), address = email.trim(), answerText = challengeAnswer.trim();
    if (!first.trim() || !last.trim() || guest.length > 200 || !address || !challenge || !answerText) { setNotice(t("calendar.booking.details")); return; }
    const submission = { nonce: challenge.nonce, token: challenge.token, answer: answerText };
    const values = (page.questions ?? []).map(q => ({ id: q.id, value: responses.get(q.id)?.trim() ?? "" })).filter(answer => answer.value);
    const answers = values.length ? values : undefined;
    if (JSON.stringify(proposed.current?.answers) !== JSON.stringify(answers) || proposed.current?.expectedVersion !== page.version || proposed.current.start !== slot.start || proposed.current.name !== guest || proposed.current.email !== address) {
      proposed.current = { expectedVersion: page.version, start: slot.start, name: guest, email: address, requestId: bookingRequestId(), answers, challenge: submission };
    } else {
      proposed.current = { ...proposed.current, challenge: submission };
    }
    setPending(true); setNotice("");
    try {
      setReceipt(await request<GuestBookingReceipt>(`${endpoint}/${id}`, proposed.current));
      choose(undefined);
    }
    catch (reason) {
      if (reason === 409) { setResponses(new Map()); choose(undefined); setNotice(t("calendar.booking.taken")); reload(); }
      else if (reason === 404) { choose(undefined); setNotice(""); setAnswer({ query, error: 404 }); }
      else if (reason === 429) { setNotice(t("calendar.booking.rateLimited")); }
      else if (reason === 400) { setNotice(t("calendar.booking.details")); setChallengeRefresh(count => count + 1); }
      else setNotice(failure());
    } finally { setPending(false); }
  }
  if (error) return <section className="cb-panel"><p role="alert">{failure(error)}</p>
    {error !== 404 && <Button onClick={reload}>{t("calendar.booking.retry")}</Button>}</section>;
  const info = answer?.page;
  const host = info?.hostName || t("calendar.calendar");
  const zoneText = bookingZone(zone, locale, slot?.start ?? page?.slots[0]?.start ?? date + "T12:00:00Z");
  function close() { if (!pending) { choose(undefined); setNotice(""); } }
  return <div className="cb-public">
    <header>
      <h2><PersonChip name={host} size={36}/></h2>
      <h1>{info?.title ?? t("calendar.booking.page")}</h1>
      {info && <div className="cb-duration"><Clock3 size={20}/>{t("calendar.booking.duration", { count: info.durationMinutes })}</div>}
      {info && info.conferencing !== "none" && <div className="cb-duration"><Video size={20}/>{t("calendar.booking.videoHint")}</div>}
      {info?.description && <div className="cb-description">{info.descriptionLines?.length
        ? <BookingDescription lines={info.descriptionLines}/> : info.description}</div>}
    </header>
    <section className="cb-calendar">
      <div className="cb-toolbar"><h2>{t("calendar.booking.select")}</h2>
        <label className="cb-zone">{zoneText}
          <SelectControl aria-label={t("calendar.timeZone")} value={zone} onChange={e => {
            const next = e.target.value;
            navigate(date === time.today(zone) ? time.today(next) : date);
            setZone(next);
          }}>{zones.map(value => <option key={value}>{value}</option>)}</SelectControl>
        </label>
      </div>
      {!slot && notice && <p role="alert">{notice}</p>}
      <BookingGrid date={date} today={time.today(zone)} zone={zone} page={page} navigate={navigate}
        choose={entry => { choose(entry); setNotice(""); }} search={setSearchFrom} searching={Boolean(searchFrom)} exhausted={exhausted}/>
    </section>
    <footer>{t("calendar.booking.powered")}</footer>
    {receipt && <BookingConfirmation booking={receipt} zone={zone} email={proposed.current?.email ?? email} close={() => {
      setReceipt(undefined); proposed.current = undefined;
      setResponses(new Map()); setFirst(""); setLast(""); setEmail(""); reload();
    }}/>}
    {slot && page && <Modal className="cb-contact" labelledBy="cb-title" focus={firstField} onClose={close}>
      <form onSubmit={event => void submit(event)}>
        <h2 id="cb-title">{page.title}</h2>
        <div>{bookingSummary(slot, zone, locale)}</div>
        <div>{zoneText}</div>
        <h3><Users size={20}/>{t("calendar.booking.contact")}</h3>
        <label>{t("calendar.booking.first")}<input ref={firstField} autoComplete="given-name" required maxLength={199} disabled={pending} value={first} onChange={e => setFirst(e.target.value)}/></label>
        <label>{t("calendar.booking.last")}<input autoComplete="family-name" required maxLength={199} disabled={pending} value={last} onChange={e => setLast(e.target.value)}/></label>
        <label>{t("calendar.booking.email")}<input type="email" autoComplete="email" required maxLength={254} disabled={pending} value={email} onChange={e => setEmail(e.target.value)}/></label>
        {page.questions?.map(q => <label key={q.id}>{q.type === "phone" ? t("calendar.schedule.phone") : q.label}{q.required && " *"}
          <TextField type={q.type === "phone" ? "tel" : "text"} autoComplete={q.type === "phone" ? "tel" : "off"} required={q.required}
            pattern={q.required ? ".*\\S.*" : undefined} maxLength={300} disabled={pending} value={responses.get(q.id) ?? ""}
            onChange={e => setResponses(new Map(responses).set(q.id, e.target.value))}/></label>)}
        {!challenge && !notice && <LoadingBar label={t("calendar.booking.verificationLoading")}/>}
        {challenge && <label>{t("calendar.booking.verification", { prompt: challenge.prompt })}
          <input inputMode="numeric" autoComplete="off" required maxLength={32} disabled={pending} value={challengeAnswer} onChange={e => setChallengeAnswer(e.target.value)}/></label>}
        {notice && <p role="alert">{notice}</p>}
        <div className="cb-actions">
          <Button disabled={pending} onClick={close}>{t("calendar.cancel")}</Button>
          {!challenge && notice && <Button onClick={() => { setNotice(""); setChallengeRefresh(value => value + 1); }}>{t("calendar.booking.retry")}</Button>}
          <Button variant="filled" className="cb-primary" type="submit" disabled={pending || !challenge}>{t("calendar.booking.book")}</Button>
        </div>
      </form>
    </Modal>}
  </div>;
}

export default function GuestBooking({ route }: { route: string }) {
  const t = useT();
  useEffect(() => { if (route.includes("/manage/")) document.title = t("calendar.booking.manage"); }, [route, t]);
  const parts = route.split("/").slice(2);
  return <main className="cb-guest">{parts.length === 1 && publicId.test(parts[0]) ? <Available key={parts[0]} id={parts[0]}/>
    : parts.length === 2 && parts[0] === "manage" && /^[A-Za-z0-9_-]{43}$/.test(parts[1]) ? <BookingManagement key={parts[1]} reference={parts[1]} request={manageGuest} background={id => <Available key={id} id={id}/>}/>
    : <section className="cb-panel"><h1>{t("calendar.booking.unavailable")}</h1></section>}</main>;
}
