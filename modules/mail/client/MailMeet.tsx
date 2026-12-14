import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { displayDateFormatter } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { CalendarDays, Check, Clock3, Copy, Keyboard, ShieldCheck, Video, VideoCall, X } from "@open-workspace/client-core/ui/icons";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";
import { createTimeService, dateOf, instant } from "@open-workspace/intl/time";

const time = createTimeService();
interface Person { id: string; name: string; picture?: string }
interface EventDetails {
  description?: string; location?: string; attendees: Person[];
  occurrences?: { recurrenceId: string; attendees: Person[]; excluded?: string[] }[];
}
interface Meeting {
  host: Person; access: "open" | "trusted" | "restricted"; recurrence?: string;
  code: string; title?: string; calendarEventId?: string; start?: number; end?: number;
  occurrence?: { start: string; end?: string; local: string };
}
type Scheduled = Meeting & { title: string; start: number; calendarEventId: string };
export interface Schedule { meetings?: Scheduled[]; error?: string }
type Invite = { code: string; error?: never } | { error: string; code?: never };
export type MeetAction = "new" | "join";

const meetingLink = (code: string) => `${location.origin}${location.pathname}#/meet/${code}`;
const formatTime = (locale: string) => displayDateFormatter(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function upcoming(meetings: Meeting[]): Scheduled[] {
  const now = Date.now();
  const scheduled: Scheduled[] = [];
  for (const meeting of meetings) {
    if (!meeting.calendarEventId) continue;
    const start = meeting.occurrence ? Date.parse(meeting.occurrence.start) : meeting.start;
    const end = meeting.occurrence ? (meeting.occurrence.end ? Date.parse(meeting.occurrence.end) : start) : meeting.end;
    if (start === undefined || (end ?? start) < now) continue;
    scheduled.push({ ...meeting, calendarEventId: meeting.calendarEventId, title: meeting.title || meeting.code, start, end });
  }
  return scheduled.sort((a, b) => a.start - b.start);
}

function JoinNow({ code }: { code: string }) {
  const t = useT();
  const off = useSession()?.servicesOff?.includes("rtc");
  return <Button variant="filled" className="ml-filled" disabled={off} title={off ? t("mail.meet.off") : undefined}
    onClick={() => { location.hash = "#/meet/" + code; }}>{t("mail.meet.now")}</Button>;
}

function MeetActions({ act }: { act(action: MeetAction): void }) {
  const t = useT();
  const off = useSession()?.servicesOff?.includes("rtc");
  return <div className="ml-meet-actions">
    <Button onClick={() => act("new")}><VideoCall size={20}/>{t("mail.meet.new")}</Button>
    <Button onClick={() => act("join")} disabled={off} title={off ? t("mail.meet.off") : undefined}><Keyboard size={20}/>{t("mail.meet.join")}</Button>
  </div>;
}

export function useSchedule(enabled: boolean): Schedule {
  const [schedule, setSchedule] = useState<Schedule>({});
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setSchedule({});
    void callCapability<{ meetings: Meeting[] }>("meet.meeting.list", {}).then(
      result => { if (active) setSchedule({ meetings: upcoming(result.meetings) }); },
      failure => { if (active) setSchedule({ error: errorText(failure) }); });
    return () => { active = false; };
  }, [enabled]);
  return schedule;
}

export function MeetMenu({ view, schedule, select, act }: {
  view?: string; schedule?: Schedule; select(code: string): void; act(action: MeetAction): void;
}) {
  const t = useT();
  const when = formatTime(useLocale());
  const preview = useSchedule(!schedule);
  const { meetings, error } = schedule ?? preview;
  return <section className="ml-meet-menu">
    <MeetActions act={act}/>
    <h3>{t("mail.meet.mine")}</h3>
    {error ? <p role="alert">{error}</p> : !meetings ? <p role="status">{t("mail.web.loading")}</p>
      : !meetings.length && <p>{t("mail.meet.empty")}</p>}
    {meetings?.map(meeting => <div className="ml-meet-event" key={meeting.code}>
      <Button aria-pressed={view === meeting.code} onClick={() => select(meeting.code)}>
        <strong>{meeting.title}</strong><span>{when(meeting.start)}</span>
      </Button>
      <JoinNow code={meeting.code}/>
    </div>)}
  </section>;
}

function CopyLink({ link }: { link: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setFailed(false);
    } catch { setFailed(true); }
  }
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  const label = copied ? t("mail.meet.copied") : t("mail.meet.copy");
  return <>
    <div className="ml-meet-link"><span>{link}</span>
      <IconButton className="ml-round" label={label} icon={Icon} onClick={copy}/>
    </div>
    {failed && <p role="alert">{t("mail.meet.copyFailed")}</p>}
  </>;
}

function MeetingDetails({ meeting, zone }: { meeting: Scheduled; zone: string }) {
  const locale = useLocale();
  const t = useT();
  const [event, setEvent] = useState<EventDetails>();
  const { start, end, calendarEventId, occurrence, host } = meeting;
  useEffect(() => {
    let active = true;
    // Calendar can withhold the invitation. The meeting and its join link remain usable.
    void callCapability<EventDetails>("calendar.event.get", { event: calendarEventId }).then(
      result => { if (active) setEvent(result); }, () => { if (active) setEvent(undefined); });
    return () => { active = false; };
  }, [calendarEventId]);

  const day = (at: number) => dateOf(time.toLocal(instant(at), zone));
  const date = displayDateFormatter(locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const clock = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  const calendar = new URLSearchParams({ event: calendarEventId });
  if (meeting.recurrence && occurrence) calendar.set("start", occurrence.start);
  const exception = event?.occurrences?.find(item => item.recurrenceId === occurrence?.start || item.recurrenceId === occurrence?.local);
  const guests = new Map(event?.attendees.map(person => [person.id, person]));
  for (const id of exception?.excluded ?? []) guests.delete(id);
  for (const person of exception?.attendees ?? []) guests.set(person.id, person);
  guests.delete(host.id);

  return <article className="ml-meeting">
    <header>
      <div className="ml-meeting-date" aria-hidden="true">
        <span>{displayDateFormatter(locale, { month: "short" })(start)}</span>
        <strong>{displayDateFormatter(locale, { day: "numeric" })(start)}</strong>
      </div>
      <div className="ml-meeting-title"><h1>{meeting.title}</h1><p>{date(start)}</p></div>
      <a href={`#/calendar/day/${day(start)}?${calendar}`}><CalendarDays size={18}/>{t("mail.meet.calendar")}</a>
    </header>
    <div className="ml-meeting-body">
      <section>
        <div className="ml-meeting-info"><Clock3 size={20}/><div>
          <strong>{clock(start)}{end && end > start && <> – {day(start) !== day(end) && date(end) + " "}{clock(end)}</>}</strong>
          <p>{end && end > start && <>{t("mail.meet.minutes", { count: Math.round((end - start) / 60000) })} · </>}{zone}</p>
        </div></div>
        <div className="ml-meeting-join">
          <div><Video size={24}/><strong>{t("mail.meet.video")}</strong><JoinNow code={meeting.code}/></div>
          <CopyLink link={meetingLink(meeting.code)}/>
        </div>
        <div className="ml-meeting-info"><ShieldCheck size={20}/><div>
          <strong>{t("mail.meet.access")}</strong><p>{t(`mail.meet.access.${meeting.access}`)}</p>
        </div></div>
        {event?.location && <><h2>{t("mail.meet.location")}</h2><p>{event.location}</p></>}
        {event?.description && <><h2>{t("mail.meet.description")}</h2><p dir="auto">{event.description}</p></>}
      </section>
      <aside>
        <h2>{t("mail.meet.organizer")}</h2>
        <div className="ml-meeting-person"><Avatar user={host} size={36}/><strong>{host.name}</strong></div>
        {guests.size > 0 && <>
          <h2>{t("mail.meet.invited", { count: guests.size })}</h2>
          {[...guests.values()].map(person => <div key={person.id} className="ml-meeting-person">
            <Avatar user={person} size={32}/><span>{person.name || person.id}</span>
          </div>)}
        </>}
      </aside>
    </div>
  </article>;
}

export function MeetPanel({ view, act, schedule, zone }: { view: string; act(action: MeetAction): void; schedule: Schedule; zone: string }) {
  const t = useT();
  const selected = schedule.meetings?.find(item => item.code === view);
  return <main className="ml-panel ml-meet-panel">
    {selected ? <MeetingDetails key={selected.code} meeting={selected} zone={zone}/> : !schedule.meetings && !schedule.error
      ? <p role="status">{t("mail.web.loading")}</p> : <div className="ml-meet-home">
      <Video size={48}/><h1>{t("mail.meet.home")}</h1>
      {view !== "home" && <p role="status">{schedule.error ?? t("mail.meet.unavailable")}</p>}
      <MeetActions act={act}/>
    </div>}
  </main>;
}

// Creation belongs to the click, never to mounting the preview or reopening the sidebar.
export function useMeetDialog() {
  const [action, setAction] = useState<MeetAction>();
  const [invite, setInvite] = useState<Invite>();
  const request = useRef(0);
  function act(next?: MeetAction) {
    const id = ++request.current;
    setAction(next);
    setInvite(undefined);
    if (next !== "new") return;
    void callCapability<{ meeting: { code: string } }>("meet.meeting.create", {}).then(
      ({ meeting }) => { if (id === request.current) setInvite({ code: meeting.code }); },
      failure => { if (id === request.current) setInvite({ error: errorText(failure) }); });
  }
  return { action, invite, act };
}

export function MeetDialog({ action, invite, share, close }: {
  action: MeetAction; invite?: Invite; share?: (link: string) => void; close(): void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const code = meetingCodeOf(value);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    element?.querySelector("input")?.focus();
    // Close before React removes the dialog so the browser can restore focus to the trigger.
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="ml-dialog ml-meet-dialog" aria-labelledby="ml-meet-title" onCancel={close}>
    <header><h2 id="ml-meet-title">{action === "join" ? t("mail.meet.join") : t("mail.meet.new")}</h2>
      <IconButton className="ml-round" icon={X} onClick={close} label={t("mail.web.dismiss")}/>
    </header>
    {action === "join" ? <form onSubmit={event => {
      event.preventDefault();
      if (code) { close(); location.hash = "#/meet/" + code; }
      else setInvalid(true);
    }}>
      <TextField aria-label={t("mail.meet.code")} placeholder={t("mail.meet.code")} value={value} aria-invalid={invalid}
        onChange={event => { setValue(event.target.value); setInvalid(false); }}/>
      {invalid && <p role="alert">{t("mail.meet.invalid")}</p>}
      <footer><Button className="ml-text-button" onClick={close}>{t("mail.web.cancel")}</Button>
        <Button type="submit" variant="filled" className="ml-filled" disabled={!value.trim()}>{t("mail.meet.enter")}</Button></footer>
    </form> : invite?.code ? <>
      <p>{t("mail.meet.share")}</p>
      <CopyLink link={meetingLink(invite.code)}/>
      <footer><Button className="ml-text-button" disabled={!share} title={!share ? t("mail.web.readOnly") : undefined}
        onClick={() => { close(); share?.(meetingLink(invite.code)); }}>{t("mail.meet.send")}</Button>
        <JoinNow code={invite.code}/></footer>
    </> : invite?.error ? <p role="alert">{invite.error}</p> : <p role="status">{t("mail.web.loading")}</p>}
  </dialog>;
}
