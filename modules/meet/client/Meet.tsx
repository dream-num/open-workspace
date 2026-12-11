import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { appById, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { LazyHairlineStage } from "@open-workspace/client-core/atmosphere";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useFormFactor } from "@open-workspace/client-core/form-factor";
import { keep, KeptPlace } from "@open-workspace/client-core/kept";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { readCard } from "@open-workspace/client-core/people/directory";
import { AppsLauncher, errorText, ProductIcon } from "@open-workspace/client-core/shell";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Copy, Keyboard, Link, Phone, Plus, Search, Users, Video, VideoCall, X } from "@open-workspace/client-core/ui/icons";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";
import type { CallView, InvitationView, ParticipantView } from "@open-workspace/core/call";
import type { AttendeeNotesView } from "@open-workspace/core/call-agent";
import type { EventEnvelope } from "@open-workspace/core/event";
import { addDays } from "@open-workspace/intl/time";
import { Avatar, CALL_ORIGIN, CALLS_SERVICE, MEET_EVENTS, type MeetingView } from "./common";
import { parseTranscriptSegmentRoute } from "./knowledge-navigation";
import { dateText, dayIn, dayNumber, meetingDay, meetingTime, todayIn, weekOf } from "./when";
import { AttendanceReports } from "./Attendance";
import { CALL_SLOT, keptCall, roomKey } from "./call/kept";
import "./meet.css";

/*
 * Meet in the page (R2; RTC-057, RTC-058), following Google Meet: the home page with its rail of Meetings and Calls, a
 * field for a code and New meeting; the green room before joining; the call with its tiles, its bar of controls and
 * its side panels (Room.tsx). Calls ring here while the page is open (RTC-058). Every action calls a capability, and
 * the server decides who may do what whatever this page shows.
 */

const Room = lazy(() => import("./Room"));
const TranscriptSource = lazy(() => import("./RecordingFile").then(module => ({ default: module.TranscriptSource })));
const MinutesSource = lazy(() => import("./RecordingFile").then(module => ({ default: module.MinutesSource })));

/** The parts of the address after `#/meet`. */
const partsOf = (route: string) => route.replace(/^\/+/, "").split("/").slice(1).filter(Boolean);
export const go = (path: string) => { location.hash = `#/meet${path ? `/${path}` : ""}`; };

export default function Meet(props: AppPageProps) {
  const session = sessionScope(useSession());
  const phone = useFormFactor() === "mobile";
  // `?answer=1` follows the call's id when the person accepted it from the ringing card.
  const [first, second, third, revision, evidence] = partsOf(props.route.split("?")[0]);
  const code = first ? meetingCodeOf(first) : undefined;
  const transcriptTarget = useMemo(() => parseTranscriptSegmentRoute(props.route), [props.route]);
  let page;
  if (first === "minutes" && second && third && /^\d+$/.test(third)) page = <MinutesSource key={[second, third, revision, evidence].join("/")} summary={second} item={Number(third)} revision={revision === undefined ? undefined : Number(revision)} evidence={evidence === undefined ? undefined : Number(evidence)}/>;
  else if (transcriptTarget) {
    page = <TranscriptSource key={props.route} target={transcriptTarget}/>;
  }
  else if (first === "call" && second) page = <KeptRoom key={second} kind="call" id={second} answer={new URLSearchParams(location.hash.split("?")[1] ?? "").get("answer") === "1"} phone={phone}/>;
  else if (code && first !== "calls") page = <KeptRoom key={code} kind="meeting" id={code} phone={phone}/>;
  else page = <Home key={session} tab={first === "calls" ? "calls" : "meetings"} phone={phone} app={props.app}/>;
  return <div className={`meet ${phone ? "meet-phone" : ""}`}>
    <Suspense fallback={<div className="meet-loading"/>}>{page}</Suspense>
    <Ringer key={session}/>
  </div>;
}

/**
 * A meeting's room, held by the shell above the routes so that the call goes on while the person opens a Doc or
 * another app in the same tab, and shown here while its page is open (RTC-063, CAP-003). A tab is in one call at a
 * time: the page of another meeting offers to go back to the call or to leave it, and does not replace it.
 */
function KeptRoom({ kind, id, answer, phone }: { kind: "meeting" | "call"; id: string; answer?: boolean; phone: boolean }) {
  const t = useT();
  const key = roomKey(kind, id);
  const inCall = useSyncExternalStore(keptCall.subscribe, keptCall.get, keptCall.get);
  const other = inCall && inCall.key !== key ? inCall : undefined;
  const [problem, setProblem] = useState<string>();
  useLayoutEffect(() => {
    if (!other) keep(CALL_SLOT, key, <Room kind={kind} id={id} answer={answer} phone={phone} keptKey={key}/>);
  }, [other, key, kind, id, answer, phone]);
  if (other) return <div className="me" role="region" aria-label={t("meet.elsewhere.title")}>
    <h1>{t("meet.elsewhere.title")}</h1>
    <p>{t("meet.elsewhere.text")}</p>
    {problem && <p role="alert">{problem}</p>}
    <div className="me-actions">
      <a className="me-home" href={other.href}>{t("meet.mini.back")}</a>
      <button type="button" className="me-again" onClick={() => { setProblem(undefined); void other.leave().catch((error: unknown) => setProblem(errorText(error))); }}>{t("meet.elsewhere.leave")}</button>
    </div>
  </div>;
  return <KeptPlace slot={CALL_SLOT}/>;
}

function Home({ tab, phone, app }: { tab: "meetings" | "calls"; phone: boolean; app: AppPageProps["app"] }) {
  const t = useT();
  const locale = useLocale();
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string>();
  // Where the organization turned calls off, meetings are still planned and nothing that holds one is offered (RAT-01).
  const off = Boolean(useSession()?.servicesOff?.includes(CALLS_SERVICE));
  const valid = meetingCodeOf(code);
  const join = (event: FormEvent) => {
    event.preventDefault();
    if (valid) go(valid);
    else setProblem(t("meet.home.badCode"));
  };
  return <div className="mh">
    <header className={`mh-bar ${tab === "calls" ? "mh-bar-calls" : ""}`}>
      <a className="mh-logo" href="#/meet"><ProductIcon kind={app.id} size={40}/><span>{t("meet.home.product")}</span></a>
      {tab !== "calls" && <div className="mh-bar-center">
        <form className="mh-code" onSubmit={join}>
          <label className="mh-code-field">
            <Keyboard size={20}/>
            <input value={code} onChange={(event) => { setCode(event.target.value); setProblem(undefined); }} placeholder={t("meet.home.codePlaceholder")} aria-label={t("meet.home.codePlaceholder")}/>
          </label>
          <button type="submit" className="mh-join" disabled={off || !code.trim()} title={off ? t("meet.home.callsOff") : undefined}>{t("meet.home.join")}</button>
        </form>
        <NewMeeting off={off}/>
      </div>}
      <div className="mh-bar-end">
        <AppsLauncher current={app.id}/>
        <AccountMenu/>
      </div>
    </header>
    {off && <p className="mh-problem" role="status">{t("meet.home.callsOff")}</p>}
    {problem && <p className="mh-problem" role="alert">{problem}</p>}
    <div className="mh-body">
      <nav className="mh-rail" aria-label={t("meet.home.rail")}>
        <a href="#/meet" className={tab === "meetings" ? "current" : ""} aria-current={tab === "meetings" ? "page" : undefined}>
          <span className="mh-rail-pill" aria-hidden="true"><CalendarDays size={22} filled={tab === "meetings"}/></span>
          <span>{t("meet.home.meetings")}</span>
        </a>
        <a href="#/meet/calls" className={tab === "calls" ? "current" : ""} aria-current={tab === "calls" ? "page" : undefined}>
          <span className="mh-rail-pill" aria-hidden="true"><Phone size={22}/></span>
          <span>{t("meet.home.calls")}</span>
        </a>
      </nav>
      <main className="mh-main">{tab === "calls" ? <Calls off={off}/> : <Meetings locale={locale} phone={phone} off={off}/>}</main>
    </div>
  </div>;
}

/** New meeting: for later, now, or scheduled in Calendar. */
function NewMeeting({ compact = false, off = false }: { compact?: boolean; off?: boolean }) {
  const title = useId();
  const t = useT();
  const servicesOff = useSession()?.servicesOff;
  const calendarApp = appById("calendar");
  const canSchedule = Boolean(calendarApp && !turnedOff(calendarApp, servicesOff));
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<MeetingView>();
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string>();
  const holder = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const later = async () => {
    setOpen(false);
    setCopied(false);
    try { setLink((await callCapability<{ meeting: MeetingView }>("meet.meeting.create", {})).meeting); } catch (error) { setProblem(errorText(error)); }
  };
  const now = async () => {
    setOpen(false);
    try { go((await callCapability<{ meeting: MeetingView }>("meet.session.create", {})).meeting.code); } catch (error) { setProblem(errorText(error)); }
  };
  const schedule = () => {
    setOpen(false);
    location.hash = "#/calendar";
  };
  const copyLink = () => {
    if (!link) return;
    const url = `${location.origin}${location.pathname}#/meet/${link.code}`;
    void navigator.clipboard?.writeText(url);
    setCopied(true);
  };
  const joinUrl = link ? `${location.origin}${location.pathname}#/meet/${link.code}` : "";
  return <div className="mh-new" ref={holder} onKeyDown={(event) => {
    if (event.key === "Escape" && (open || link)) {
      setOpen(false); setLink(undefined); trigger.current?.focus();
    }
  }}>
    <button type="button" ref={trigger} className={`mh-pill mh-pill-new ${compact ? "mh-pill-large" : ""}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><VideoCall size={20}/><span>{compact ? t("meet.home.new") : t("meet.home.newMeeting")}</span></button>
    {open && <div className="mh-menu" role="menu">
      <button type="button" role="menuitem" onClick={later}><Link size={20}/><span>{t("meet.home.forLater")}</span></button>
      <button type="button" role="menuitem" onClick={now} disabled={off} title={off ? t("meet.home.callsOff") : undefined}><Plus size={20}/><span>{t("meet.home.instant")}</span></button>
      <button type="button" role="menuitem" onClick={canSchedule ? schedule : undefined} disabled={!canSchedule} title={!canSchedule ? t("meet.home.scheduleWhy") : undefined}><CalendarDays size={20}/><span>{t("meet.home.schedule")}</span></button>
    </div>}
    {link && <div className="mh-dialog-backdrop" onClick={() => setLink(undefined)}>
      <div className="mh-dialog" role="dialog" aria-modal="true" aria-labelledby={title} onClick={(event) => event.stopPropagation()}>
        <div className="mh-dialog-head">
          <h2 id={title}>{t("meet.home.linkTitle")}</h2>
          <button type="button" className="mh-dialog-close" aria-label={t("meet.close")} title={t("meet.close")} onClick={() => setLink(undefined)}><X size={20}/></button>
        </div>
        <p className="mh-dialog-intro">{t("meet.home.linkText")}</p>
        <div className="mh-link-card">
          <div className="mh-link">
            <span data-testid="meeting-link">{joinUrl}</span>
            <button type="button" className="mh-link-copy" aria-label={t("meet.home.copy")} title={copied ? t("meet.home.copied") : t("meet.home.copy")} onClick={copyLink}>{copied ? <Check size={20}/> : <Copy size={20}/>}</button>
          </div>
          <button type="button" className="mh-link-copy-text" onClick={copyLink}>{copied ? <Check size={18}/> : <Copy size={18}/>}<span>{copied ? t("meet.home.copied") : t("meet.home.copy")}</span></button>
        </div>
        <div className="mh-dialog-actions">
          <button type="button" className="mh-primary" onClick={() => go(link.code)} disabled={off} title={off ? t("meet.home.callsOff") : undefined}>{t("meet.home.joinNow")}</button>
        </div>
      </div>
    </div>}
    {problem && <p className="mh-problem" role="alert">{problem}</p>}
  </div>;
}

/** Interactive 3D Hairline studio stage illustration for an open day in Meetings. */
function EmptyIllustration() {
  return <div className="mh-illustration" aria-hidden="true">
    <LazyHairlineStage variant="meet-empty" frameless alive interactive/>
  </div>;
}

/** When a meeting starts on the reader's clock, with the meeting's own time and zone beside it where they read differently (G7). */
function MeetingTime({ meeting, zone, locale }: { meeting: MeetingView; zone: string; locale: string }) {
  const t = useT();
  const when = meetingTime(meeting, zone, locale);
  if (!when) return <div className="mh-list-time">{meeting.call ? t("meet.home.now") : t("meet.home.anytime")}</div>;
  return <div className="mh-list-time">
    {when.time}
    {when.own && <small className="mh-list-zone" title={t("meet.home.ownZone", { zone: meeting.timeZone })}>{when.own}</small>}
  </div>;
}

function Meetings({ locale, phone, off }: { locale: string; phone: boolean; off: boolean }) {
  const t = useT();
  // The reader's own zone, as their settings resolved it (G7): their days and their clock, never the browser's unless they follow it.
  const zone = useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();
  const [meetings, setMeetings] = useState<MeetingView[]>();
  const [attendeeNotes, setAttendeeNotes] = useState<AttendeeNotesView[]>([]);
  const [problem, setProblem] = useState<string>();
  const today = todayIn(zone);
  const [day, setDay] = useState(today);
  const read = useCallback(() => { void callCapability<{ meetings: MeetingView[] }>("meet.meeting.list", {}).then((answer) => { setMeetings(answer.meetings); setProblem(undefined); }, (error) => { setMeetings(undefined); setProblem(errorText(error)); }); }, []);
  const readNotes = useCallback(() => { void callCapability<{ notes: AttendeeNotesView[] }>("meet.attendee.notes.list", { limit: 10 }).then((answer) => setAttendeeNotes(answer.notes), () => undefined); }, []);
  useEffect(read, [read]);
  useEffect(readNotes, [readNotes]);
  useLiveEvents([MEET_EVENTS.meetings, "rtc.call.*"], read, read);
  useLiveEvents([MEET_EVENTS.attendeeNotesReady], readNotes, readNotes);
  const week = useMemo(() => weekOf(day), [day]);
  const shift = (days: number) => setDay(addDays(day, days));
  const onDay = (meetings ?? []).filter((meeting) => {
    const held = meetingDay(meeting, zone);
    return held ? held === day : day === today && Boolean(meeting.call || dayIn(meeting.createdAt, zone) === today);
  });
  return <section className="mh-day" aria-label={t("meet.home.meetings")}>
    <div className="mh-day-head">
      <div className="mh-day-title">
        <h1>{dateText(day, locale, { weekday: "short", month: "short", day: "numeric" })}</h1>
        <a className="mh-calendar-link" href="#/calendar" aria-label={t("meet.home.openCalendar")} title={t("meet.home.openCalendar")}><CalendarDays size={20}/></a>
      </div>
      <div className="mh-week">
        <button type="button" className="mh-arrow" aria-label={t("meet.home.previousWeek")} title={t("meet.home.previousWeek")} onClick={() => shift(-7)}><ChevronLeft size={20}/></button>
        {!phone && week.map((date) => <button key={date} type="button" className={`mh-date ${date === today ? "today" : ""} ${date === day ? "chosen" : ""}`} onClick={() => setDay(date)} aria-pressed={date === day}>
          <span>{dateText(date, locale, { weekday: "short" })}</span><strong>{dayNumber(date)}</strong>
        </button>)}
        <button type="button" className="mh-arrow" aria-label={t("meet.home.nextWeek")} title={t("meet.home.nextWeek")} onClick={() => shift(7)}><ChevronRight size={20}/></button>
      </div>
    </div>
    {problem && <p className="mh-problem" role="alert">{problem}</p>}
    {meetings && !onDay.length && <div className="mh-empty">
      <EmptyIllustration/>
      <h2>{t("meet.home.nothingToday")}</h2>
      <p>{t("meet.home.nothingTodayText")}</p>
      <NewMeeting compact off={off}/>
    </div>}
    {onDay.length > 0 && <ul className="mh-list">
      {onDay.map((meeting) => <li key={meeting.id}>
        <MeetingTime meeting={meeting} zone={zone} locale={locale}/>
        <div className="mh-list-what"><strong>{meeting.title || t("meet.home.untitled")}</strong><span>{meeting.code}{meeting.call ? ` · ${t("meet.home.inProgress")}` : ""}</span></div>
        {meeting.you === "host" && <AttendanceReports meeting={meeting.id}/>}
        <button type="button" className="mh-pill mh-pill-join" onClick={() => go(meeting.code)} disabled={off} title={off ? t("meet.home.callsOff") : undefined}>{t("meet.home.join")}</button>
      </li>)}
    </ul>}
    {attendeeNotes.length > 0 && <section className="mh-attend-notes" data-testid="attendee-notes-section" aria-label={t("meet.attend.notesHeading")}>
      <div className="mh-attend-notes-head">
        <h2>{t("meet.attend.notesHeading")}</h2>
        <span className="mh-attend-privacy">{t("meet.attend.notesPrivacy")}</span>
      </div>
      <ul className="mh-attend-notes-list">
        {attendeeNotes.map((note) => <li key={note.id} className="mh-attend-note-card" data-testid="attendee-note-card">
          <div className="mh-attend-note-top">
            <strong>{note.meetingTitle || t("meet.home.untitled")}</strong>
            <span className="mh-attend-note-meta">{t("meet.attend.notesAgent", { agent: note.agentName })}</span>
          </div>
          <div className="mh-attend-note-badges">
            {note.spokeUpdate && <span className="mh-attend-badge">{t("meet.attend.notesSpoke")}</span>}
            {note.leftReason === "person_joined" && <span className="mh-attend-badge">{t("meet.attend.notesPersonJoined")}</span>}
          </div>
          <p className="mh-attend-note-summary">{note.summary}</p>
          {note.items.length > 0 && <ul className="mh-attend-note-items">
            {note.items.map((item) => <li key={item.id}>
              <span className="mh-attend-item-kind">{t(`meet.attend.notesKind.${item.kind}`)}</span>
              {item.speaker && <strong>{item.speaker}:</strong>}
              <span>{item.text}</span>
            </li>)}
          </ul>}
        </li>)}
      </ul>
    </section>}
  </section>;
}

interface Member { userId: string; name: string; email?: string; picture?: string; role: string; state: string }

/** Interactive 3D Hairline dual-node acoustic bridge illustration for Calls empty state. */
function CallsIllustration() {
  return <div className="mh-calls-illustration" aria-hidden="true">
    <LazyHairlineStage variant="calls-empty" frameless alive interactive/>
  </div>;
}

/** Calls: ring people of the organization directly, as Google Meet's Calls does, and the calls one had. */
function Calls({ off }: { off: boolean }) {
  const t = useT();
  const locale = useLocale();
  const me = useSession()?.principal?.user.id;
  const [query, setQuery] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [history, setHistory] = useState<CallView[]>([]);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    void callCapability<Member[]>("organization.member.list", {}).then((list) => setMembers(list.filter((member) => member.state === "active" && member.userId !== me)), () => setMembers([]));
  }, [me]);
  const read = useCallback(() => { void callCapability<{ calls: CallView[] }>("rtc.call.list", { limit: 20 }).then((answer) => setHistory(answer.calls.filter((call) => call.origin.type === CALL_ORIGIN)), () => undefined); }, []);
  useEffect(read, [read]);
  useLiveEvents(["rtc.call.*"], read, read);
  const shown = members.filter((member) => !query.trim() || `${member.name} ${member.email ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()));
  const name = (id: string) => members.find((member) => member.userId === id)?.name ?? id;
  const ring = async () => {
    try { go(`call/${(await callCapability<{ call: CallView }>("meet.call.start", { users: chosen })).call.id}`); } catch (error) { setProblem(errorText(error)); }
  };
  const when = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const showHero = !query.trim() && shown.length === 0 && history.length === 0;
  return <section className="mh-calls" aria-label={t("meet.home.calls")}>
    <div className="mh-calls-card">
      <div className="mh-calls-search">
        <label className="mh-calls-input"><Search size={22}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("meet.calls.search")} aria-label={t("meet.calls.search")}/></label>
        <button type="button" className="mh-pill mh-pill-new" disabled={off || !chosen.length} title={off ? t("meet.home.callsOff") : undefined} onClick={ring}><Phone size={20}/><span>{chosen.length > 1 ? t("meet.calls.callGroup", { count: chosen.length }) : t("meet.calls.call")}</span></button>
      </div>
    </div>
    {problem && <p className="mh-problem" role="alert">{problem}</p>}
    {showHero ? <div className="mh-calls-hero">
      <CallsIllustration/>
      <h2>{t("meet.calls.heroTitle")}</h2>
      <p>{t("meet.calls.heroSubtitle")}</p>
    </div> : <>
      {shown.length > 0 && <div className="mh-calls-section">
        <h2 className="mh-calls-heading"><Users size={18}/>{t("meet.calls.people")}</h2>
        <ul className="mh-people">
          {shown.map((member) => <li key={member.userId}>
            <label>
              <input type="checkbox" checked={chosen.includes(member.userId)} onChange={(event) => setChosen(event.target.checked ? [...chosen, member.userId] : chosen.filter((id) => id !== member.userId))} aria-label={t("meet.calls.choose", { name: member.name })}/>
              <Avatar id={member.userId} name={member.name} picture={member.picture} size={40}/>
              <span><strong>{member.name}</strong>{member.email && <small>{member.email}</small>}</span>
            </label>
          </li>)}
        </ul>
      </div>}
      <div className="mh-calls-section">
        <h2 className="mh-calls-heading">{t("meet.calls.history")}</h2>
        {!history.length && <p className="mh-quiet">{t("meet.calls.noHistory")}</p>}
        <ul className="mh-history">
          {history.map((call) => <li key={call.id}>
            <span className="mh-history-icon" aria-hidden="true"><Phone size={18}/></span>
            <span><strong>{call.createdBy === me ? t("meet.calls.outgoing") : t("meet.calls.incoming", { name: name(call.createdBy) })}</strong>
              <small>{when.format(call.createdAt)} · {t(`meet.calls.state.${call.state === "ended" || call.state === "failed" ? "ended" : "live"}`)}</small></span>
            {call.state !== "ended" && call.state !== "failed" && <button type="button" className="mh-pill mh-pill-join" disabled={off} title={off ? t("meet.home.callsOff") : undefined} onClick={() => go(`call/${call.id}`)}>{t("meet.home.join")}</button>}
          </li>)}
        </ul>
      </div>
    </>}
  </section>;
}

/** The calls ringing for the person, while any page of Meet is open (RTC-007, RTC-058). */
function Ringer() {
  const t = useT();
  const [ringing, setRinging] = useState<InvitationView[]>([]);
  const [caller, setCaller] = useState<ParticipantView["user"]>();
  const read = useCallback(() => {
    void callCapability<{ invitations: InvitationView[] }>("rtc.call.ringing", {}).then((answer) => setRinging(answer.invitations), () => undefined);
  }, []);
  useEffect(read, [read]);
  useLiveEvents(["rtc.invitation.*", "rtc.call.ended"], useCallback((_event: EventEnvelope) => read(), [read]), read);
  // A ringing call stops by itself when its time runs out, even if no event says so.
  useEffect(() => {
    if (!ringing.length) return;
    const next = Math.min(...ringing.map((entry) => entry.expiresAt)) - Date.now();
    const timer = setTimeout(read, Math.max(0, next) + 500);
    return () => clearTimeout(timer);
  }, [ringing, read]);
  const current = ringing.find((entry) => entry.call !== partsOf(location.hash.slice(1).split("?")[0])[1]);
  const invitedBy = current?.invitedBy;
  useEffect(() => {
    if (!invitedBy) return;
    let live = true;
    void readCard(invitedBy).then(card => {
      if (live) setCaller({ id: invitedBy, name: card?.name ?? invitedBy, picture: card?.picture });
    });
    return () => { live = false; };
  }, [invitedBy]);
  useEffect(() => {
    if (current && "vibrate" in navigator) navigator.vibrate?.([400, 200, 400]);
  }, [current]);
  if (!current) return null;
  const answer = async (accept: boolean) => {
    if (accept) { go(`call/${current.call}?answer=1`); setRinging([]); return; }
    try { await callCapability("rtc.call.answer", { call: current.call, accept: false }); } catch (error) { if (!(error instanceof CapabilityRefusal)) throw error; }
    read();
  };
  const shown = caller?.id === current.invitedBy ? caller : undefined;
  return <div className="mr" role="alertdialog" aria-labelledby="mr-title" aria-describedby="mr-text">
    <Avatar id={current.invitedBy} name={shown?.name ?? "?"} picture={shown?.picture} size={64}/>
    <div>
      <h2 id="mr-title">{shown?.name}</h2>
      <p id="mr-text">{t("meet.ring.incoming")}</p>
    </div>
    <div className="mr-actions">
      <button type="button" className="mr-decline" onClick={() => void answer(false)} aria-label={t("meet.ring.decline")} title={t("meet.ring.decline")}><Phone size={24}/></button>
      <button type="button" className="mr-accept" onClick={() => void answer(true)} aria-label={t("meet.ring.accept")} title={t("meet.ring.accept")}><Video size={24}/></button>
    </div>
  </div>;
}
