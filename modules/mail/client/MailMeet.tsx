import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDateFormatter } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { Check, Copy, Keyboard, Video, VideoCall, X } from "@open-workspace/client-core/ui/icons";
import { meetingCodeOf } from "@open-workspace/core/meeting-code";

interface Meeting {
  code: string; title?: string; calendarEventId?: string; start?: number; end?: number;
  occurrence?: { start: string; end?: string };
}
type Scheduled = { code: string; title: string; start: number };
type Invite = { code: string; error?: never } | { error: string; code?: never };
export type MeetView = "home" | Scheduled;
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
    scheduled.push({ code: meeting.code, title: meeting.title || meeting.code, start });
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

export function MeetMenu({ view, select, act }: { view?: MeetView; select(view: MeetView): void; act(action: MeetAction): void }) {
  const t = useT();
  const when = formatTime(useLocale());
  const [meetings, setMeetings] = useState<Scheduled[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void callCapability<{ meetings: Meeting[] }>("meet.meeting.list", {}).then(
      result => { if (active) setMeetings(upcoming(result.meetings)); },
      failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, []);
  return <section className="ml-meet-menu">
    <MeetActions act={act}/>
    <h3>{t("mail.meet.mine")}</h3>
    {error ? <p role="alert">{error}</p> : !meetings ? <p role="status">{t("mail.web.loading")}</p>
      : !meetings.length && <p>{t("mail.meet.empty")}</p>}
    {meetings?.map(meeting => <div className="ml-meet-event" key={meeting.code}>
      <Button aria-pressed={view && view !== "home" && view.code === meeting.code} onClick={() => select(meeting)}>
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

export function MeetPanel({ view, act }: { view: MeetView; act(action: MeetAction): void }) {
  const t = useT();
  const when = formatTime(useLocale());
  return <main className="ml-panel ml-meet-panel">
    {view === "home" ? <div className="ml-meet-home">
      <Video size={48}/><h1>{t("mail.meet.home")}</h1>
      <MeetActions act={act}/>
    </div> : <>
      <header><h1>{view.title}</h1><JoinNow code={view.code}/></header>
      <p>{when(view.start)}</p>
      <CopyLink key={view.code} link={meetingLink(view.code)}/>
    </>}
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
