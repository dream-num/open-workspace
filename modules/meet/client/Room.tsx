import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import {
  Captions, Copy, EllipsisVertical, Hand, HostControls, Info, Lock, MessageSquareText, Mic, MicOff, PhoneOff, Recording, ScreenShare, ScreenShareOff,
  Settings, SwitchCamera, UserPlus, Users, Video, VideoOff, X,
} from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import type { CallSnapshot, CallView, JoinAnswer, ParticipantView } from "@open-workspace/core/call";
import type { EventEnvelope } from "@open-workspace/core/event";
import { CallSession, type CallState, type RemoteMedia } from "./call/session";
import { capture, captureOne, captureScreen, listDevices, speakerChoice, watchDevices, type DeviceProblem, type Devices } from "./call/devices";
import { Avatar, MEET_EVENTS, type MeetingView } from "./common";
import { go } from "./Meet";

/*
 * A meeting or a call, from the green room to the end (R2 to R4; RTC-010, RTC-011, RTC-012, RTC-057, RTC-058). The
 * green room shows one's own preview, lets one pick devices and turn them off, and says who is there; the call shows
 * a tile for each person, the bar of controls at the bottom, and the panels of people, chat, details and host
 * controls on the side, as Google Meet has them. What is not built is shown disabled with the reason.
 */

interface Props { kind: "meeting" | "call"; id: string; answer?: boolean; phone: boolean }

const keepFor = (key: string) => ({
  get: () => sessionStorage.getItem(`meet.endpoint.${key}`) ?? undefined,
  set: (endpoint: string | undefined) => endpoint ? sessionStorage.setItem(`meet.endpoint.${key}`, endpoint) : sessionStorage.removeItem(`meet.endpoint.${key}`),
});
const clientKind = (phone: boolean) => phone ? "phone-page" as const : "page" as const;

export default function Room({ kind, id, answer, phone }: Props) {
  const t = useT();
  const [meeting, setMeeting] = useState<MeetingView>();
  const [call, setCall] = useState<CallView>();
  const [problem, setProblem] = useState<string>();
  const [session, setSession] = useState<CallSession>();
  // A meeting shows the green room first; a call one answers or places goes straight in, as Google Meet's calls do.
  const [ready, setReady] = useState(kind === "call");
  const [preview, setPreview] = useState<{ stream: MediaStream; audio: boolean; video: boolean; facing?: "user" | "environment" }>();

  useEffect(() => {
    if (kind === "meeting") void callCapability<{ meeting: MeetingView }>("meet.meeting.get", { code: id }).then((found) => setMeeting(found.meeting), (error) => setProblem(errorText(error)));
    else void callCapability<{ call: CallView }>("rtc.call.get", { call: id }).then((found) => setCall(found.call), (error) => setProblem(errorText(error)));
  }, [kind, id]);

  const start = useCallback(async (chosen: { stream: MediaStream; audio: boolean; video: boolean }) => {
    const join = async (endpoint?: string): Promise<JoinAnswer> => {
      const options = { clientKind: clientKind(phone), ...(endpoint ? { endpoint } : {}) };
      if (kind === "meeting") return (await callCapability<{ join: JoinAnswer }>("meet.session.join", { code: id, ...options })).join;
      if (answer && !endpoint) return callCapability<JoinAnswer>("rtc.call.answer", { call: id, accept: true, ...options });
      return callCapability<JoinAnswer>("rtc.call.join", { call: id, ...options });
    };
    const made = new CallSession({ join, stream: chosen.stream, audio: chosen.audio, video: chosen.video, keep: keepFor(id), log: (message, detail) => console.warn(message, detail) });
    setSession(made);
    await made.start();
  }, [kind, id, answer, phone]);

  // A call one answers or places joins with the microphone and the camera, as the person allows.
  useEffect(() => {
    if (kind !== "call" || session) return;
    let live = true;
    void capture({ audio: true, video: true, facing: phone ? "user" : undefined }).then(({ stream, problems }) => {
      if (live) void start({ stream, audio: !problems.audio, video: !problems.video });
    });
    return () => { live = false; };
  }, [kind, session, start, phone]);

  // Leaving the page lets go of the call and of the devices: the camera's light goes out (RTC-010).
  const held = useRef<{ session?: CallSession; stream?: MediaStream }>({});
  held.current = { session, stream: session?.state.local.stream ?? preview?.stream };
  useEffect(() => () => {
    held.current.session?.dispose();
    held.current.stream?.getTracks().forEach((track) => track.stop());
  }, []);

  if (problem) return <Ended title={t("meet.room.notFound")} text={problem}/>;
  if (!session) {
    if (kind === "call" || ready) return <div className="mg-wait"><p>{t("meet.room.joining")}</p></div>;
    return <GreenRoom meeting={meeting} phone={phone} onPreview={setPreview} onJoin={(chosen) => { setReady(true); void start(chosen); }}/>;
  }
  return <Session session={session} meeting={meeting} call={call} phone={phone} onAgain={() => { setSession(undefined); setReady(false); }}/>;
}

/** Before joining: one's own preview, the devices, who is there, and the button to join or to ask (RTC-010). */
function GreenRoom({ meeting, phone, onJoin, onPreview }: {
  meeting?: MeetingView; phone: boolean;
  onJoin(chosen: { stream: MediaStream; audio: boolean; video: boolean }): void;
  onPreview(chosen: { stream: MediaStream; audio: boolean; video: boolean }): void;
}) {
  const t = useT();
  const principal = useSession()?.principal;
  const who = principal?.user;
  const [stream, setStream] = useState<MediaStream>();
  const [audio, setAudio] = useState(true);
  const [video, setVideo] = useState(true);
  const [problems, setProblems] = useState<{ audio?: DeviceProblem; video?: DeviceProblem }>({});
  const [devices, setDevices] = useState<Devices>({ microphones: [], cameras: [], speakers: [] });
  const [microphone, setMicrophone] = useState<string>();
  const [camera, setCamera] = useState<string>();
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const view = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let live = true;
    void capture({ audio: true, video: true, ...(phone ? { facing } : {}), microphone, camera }).then((made) => {
      if (!live) { made.stream.getTracks().forEach((track) => track.stop()); return; }
      setStream((old) => { old?.getTracks().forEach((track) => track.stop()); return made.stream; });
      setProblems(made.problems);
      if (made.problems.audio) setAudio(false);
      if (made.problems.video) setVideo(false);
      void listDevices().then(setDevices);
    });
    return () => { live = false; };
  }, [microphone, camera, facing, phone]);
  useEffect(() => watchDevices(() => void listDevices().then(setDevices)), []);
  useEffect(() => { if (view.current && stream) view.current.srcObject = stream; }, [stream, video]);
  useEffect(() => { stream?.getAudioTracks().forEach((track) => { track.enabled = audio; }); }, [stream, audio]);
  useEffect(() => { if (stream) onPreview({ stream, audio, video }); }, [stream, audio, video, onPreview]);

  const join = (event: FormEvent) => {
    event.preventDefault();
    if (!stream) return;
    // The camera stays off unless the person left it on: its track is stopped, and its light goes out.
    if (!video) stream.getVideoTracks().forEach((track) => { track.stop(); stream.removeTrack(track); });
    onJoin({ stream, audio, video });
  };
  // Who is not invited and not let in by the meeting's access asks, as Google Meet's button says.
  const guest = principal?.workspace?.role === "guest";
  const asks = meeting && meeting.you === "none" && (meeting.access === "restricted" || guest);
  const here = meeting?.call ? t("meet.green.inProgress") : t("meet.green.nobody");
  const problemText = (problem?: DeviceProblem) => problem ? t(`meet.device.${problem}`) : undefined;
  return <div className="mg">
    <div className="mg-preview">
      <div className="mg-video">
        {video && stream?.getVideoTracks().length ? <video ref={view} autoPlay playsInline muted className="mg-self"/> : <div className="mg-off">{problemText(problems.video) ?? t("meet.green.cameraOff")}</div>}
        <span className="mg-name">{who?.name}</span>
        <div className="mg-toggles">
          <button type="button" className={`mg-round ${audio ? "" : "off"}`} disabled={Boolean(problems.audio)} onClick={() => setAudio(!audio)}
            aria-label={audio ? t("meet.control.micOff") : t("meet.control.micOn")} title={problemText(problems.audio) ?? (audio ? t("meet.control.micOff") : t("meet.control.micOn"))} aria-pressed={!audio}>
            {audio ? <Mic size={24}/> : <MicOff size={24}/>}
          </button>
          <button type="button" className={`mg-round ${video ? "" : "off"}`} disabled={Boolean(problems.video)} onClick={() => setVideo(!video)}
            aria-label={video ? t("meet.control.cameraOff") : t("meet.control.cameraOn")} title={problemText(problems.video) ?? (video ? t("meet.control.cameraOff") : t("meet.control.cameraOn"))} aria-pressed={!video}>
            {video ? <Video size={24}/> : <VideoOff size={24}/>}
          </button>
          {phone && <button type="button" className="mg-round" onClick={() => setFacing(facing === "user" ? "environment" : "user")} aria-label={t("meet.control.switchCamera")} title={t("meet.control.switchCamera")}><SwitchCamera size={24}/></button>}
        </div>
      </div>
      {!phone && <div className="mg-devices">
        <label><Mic size={18}/><select aria-label={t("meet.green.microphone")} value={microphone ?? ""} onChange={(event) => setMicrophone(event.target.value || undefined)} disabled={!devices.microphones.length}>
          {devices.microphones.length ? devices.microphones.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("meet.green.microphone")}</option>) : <option value="">{t("meet.device.missing")}</option>}
        </select></label>
        <label><Video size={18}/><select aria-label={t("meet.green.camera")} value={camera ?? ""} onChange={(event) => setCamera(event.target.value || undefined)} disabled={!devices.cameras.length}>
          {devices.cameras.length ? devices.cameras.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("meet.green.camera")}</option>) : <option value="">{t("meet.device.missing")}</option>}
        </select></label>
        <label title={speakerChoice() ? undefined : t("meet.green.speakerWhy")}><Settings size={18}/><select aria-label={t("meet.green.speaker")} disabled={!speakerChoice() || !devices.speakers.length}>
          {devices.speakers.length ? devices.speakers.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("meet.green.speaker")}</option>) : <option value="">{t("meet.green.systemSpeaker")}</option>}
        </select></label>
      </div>}
    </div>
    <form className="mg-side" onSubmit={join}>
      <h1>{t("meet.green.ready")}</h1>
      {meeting?.title && <p className="mg-title">{meeting.title}</p>}
      <p className="mg-here">{here}</p>
      <button type="submit" className="mg-join" disabled={!stream}>{asks ? t("meet.green.ask") : t("meet.green.joinNow")}</button>
      <p className="mg-other">{t("meet.green.otherWays")}</p>
      <button type="button" className="mg-present" disabled title={t("meet.green.presentWhy")}><ScreenShare size={20}/>{t("meet.green.present")}</button>
    </form>
  </div>;
}

function Ended({ title, text, again }: { title: string; text?: string; again?: () => void }) {
  const t = useT();
  return <div className="me" role="status">
    <h1>{title}</h1>
    {text && <p>{text}</p>}
    <div className="me-actions">
      {again && <button type="button" className="me-again" onClick={again}>{t("meet.ended.rejoin")}</button>}
      <button type="button" className="me-home" onClick={() => go("")}>{t("meet.ended.home")}</button>
    </div>
  </div>;
}

type Panel = "people" | "chat" | "info" | "host" | "settings" | undefined;

/** The call: waiting to be let in, in it, or out of it. */
function Session({ session, meeting, call, phone, onAgain }: { session: CallSession; meeting?: MeetingView; call?: CallView; phone: boolean; onAgain(): void }) {
  const t = useT();
  const state = useSyncExternalStore(session.subscribe, session.getState);
  const participant = state.answer?.participant;
  useEffect(() => {
    if (["ended", "removed", "denied", "failed"].includes(state.phase)) {
      state.local.stream?.getTracks().forEach((track) => track.stop());
      state.local.screenStream?.getTracks().forEach((track) => track.stop());
    }
  }, [state.phase, state.local.stream, state.local.screenStream]);
  // Let in, or not, by a host: the waiting person hears it on the live channel (RTC-022).
  useLiveEvents(["rtc.participant.admitted", "rtc.participant.denied"], useCallback((event: EventEnvelope) => {
    const data = event.data as { participant?: string };
    if (data.participant && data.participant === participant) void session.admitted(event.type === "rtc.participant.admitted");
  }, [participant, session]));
  if (state.phase === "waiting") return <div className="mg-wait" role="status"><h1>{t("meet.wait.asking")}</h1><p>{t("meet.wait.text")}</p>
    <button type="button" className="me-home" onClick={() => { void callCapability("rtc.call.leave", { call: state.answer!.call.id }).catch(() => undefined); go(""); }}>{t("meet.wait.cancel")}</button></div>;
  if (state.phase === "denied") return <Ended title={t("meet.ended.denied")} text={state.reason}/>;
  if (state.phase === "removed") return <Ended title={t("meet.ended.removed")}/>;
  if (state.phase === "failed") return <Ended title={t("meet.ended.failed")} text={state.reason} again={onAgain}/>;
  if (state.phase === "ended") return <Ended title={state.reason === "left" ? t("meet.ended.left") : t("meet.ended.ended")} again={state.reason === "left" ? onAgain : undefined}/>;
  if (!state.snapshot) return <div className="mg-wait" role="status"><p>{t("meet.room.joining")}</p></div>;
  return <CallScreen session={session} state={state} snapshot={state.snapshot} meeting={meeting} call={call} phone={phone}/>;
}

function Tile({ participant, you, media, stream, speaker, big }: {
  participant: ParticipantView; you: boolean; media: RemoteMedia[]; stream?: MediaStream; speaker?: string; big?: boolean;
}) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const camera = you ? stream?.getVideoTracks()[0] : media.find((entry) => entry.source === "camera" && !entry.paused)?.track;
  const audioOff = you ? undefined : !media.some((entry) => entry.source === "microphone" && !entry.paused);
  useEffect(() => {
    if (video.current) video.current.srcObject = camera ? new MediaStream([camera]) : null;
  }, [camera]);
  return <div className={`mc-tile ${big ? "big" : ""}`} data-participant={participant.user.name} data-testid="tile">
    {camera ? <video ref={video} autoPlay playsInline muted className={you ? "mirror" : ""} data-remote={you ? undefined : "camera"}/> : <Avatar name={participant.user.name} picture={participant.user.picture} size={big ? 160 : 96}/>}
    {!you && media.filter((entry) => entry.source === "microphone").map((entry) => <RemoteAudio key={entry.track.id} track={entry.track} speaker={speaker}/>)}
    <span className="mc-name">{you ? t("meet.call.you") : participant.user.name}{participant.role === "host" || participant.role === "cohost" ? ` · ${t(`meet.role.${participant.role}`)}` : ""}</span>
    {(audioOff || participant.stopped.audio) && <span className="mc-muted" role="img" aria-label={t("meet.call.muted")} title={t("meet.call.muted")}><MicOff size={16}/></span>}
    {participant.hand && <span className="mc-hand" role="img" aria-label={t("meet.call.handRaised")} title={t("meet.call.handRaised")}><Hand size={20}/></span>}
    {participant.endpoints.some((endpoint) => endpoint.state === "reconnecting") && <span className="mc-badge">{t("meet.call.reconnecting")}</span>}
  </div>;
}

function RemoteAudio({ track, speaker }: { track: MediaStreamTrack; speaker?: string }) {
  const element = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (!element.current) return;
    element.current.srcObject = new MediaStream([track]);
    if (speaker && "setSinkId" in element.current) void (element.current as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(speaker).catch(() => undefined);
  }, [track, speaker]);
  return <audio ref={element} autoPlay data-remote="audio"/>;
}

function ScreenTile({ track, name, you }: { track: MediaStreamTrack; name: string; you: boolean }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (video.current) video.current.srcObject = new MediaStream([track]); }, [track]);
  return <div className="mc-tile big mc-screen" data-testid="screen-tile">
    <video ref={video} autoPlay playsInline muted data-remote={you ? undefined : "screen"}/>
    <span className="mc-name">{you ? t("meet.call.youPresenting") : t("meet.call.presenting", { name })}</span>
  </div>;
}

/** The grid's columns for a number of tiles, as Google Meet's automatic layout grows. */
const columnsFor = (count: number, phone: boolean) => phone ? (count > 2 ? 2 : 1) : count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;

function CallScreen({ session, state, snapshot, meeting, call, phone }: { session: CallSession; state: CallState; snapshot: CallSnapshot; meeting?: MeetingView; call?: CallView; phone: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [panel, setPanel] = useState<Panel>();
  const [problem, setProblem] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const [more, setMore] = useState(false);
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const [recordings, setRecordings] = useState<{ id: string; state: string }[]>();
  const [unread, setUnread] = useState(0);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(timer); }, []);
  const you = snapshot.participants.find((entry) => entry.id === snapshot.you.participant);
  const host = snapshot.you.role === "host" || snapshot.you.role === "cohost";
  const may = (action: string) => snapshot.you.actions.includes(action as never);
  const present = snapshot.participants.filter((entry) => entry.admission === "admitted" && (entry.endpoints.length > 0 || entry.id === you?.id));
  const waiting = snapshot.participants.filter((entry) => entry.admission === "waiting");
  const ringing = snapshot.call.state === "ringing";
  const screens = [
    ...(state.local.screen && state.local.screenStream ? [{ track: state.local.screenStream.getVideoTracks()[0], name: you?.user.name ?? "", you: true }] : []),
    ...state.remote.filter((entry) => entry.source === "screen").map((entry) => ({ track: entry.track, name: snapshot.participants.find((person) => person.id === entry.participant)?.user.name ?? "", you: false })),
  ];
  const readRecordings = useCallback(() => {
    void callCapability<{ recordings: { id: string; state: string }[] }>("recording.recording.list", { call: snapshot.call.id }).then((answer) => setRecordings(answer.recordings), () => setRecordings(undefined));
  }, [snapshot.call.id]);
  useEffect(readRecordings, [readRecordings]);
  // Whether recording can start here at all: installed, and a recorder set up; the catalog says why not (RTC-059).
  const [recorder, setRecorder] = useState<{ state: string; reason?: string }>();
  useEffect(() => {
    void fetch(routes.capabilities, { cache: "no-store" }).then((response) => response.json() as Promise<{ id: string; availability: { state: string; reason?: string } }[]>)
      .then((list) => setRecorder(list.find((entry) => entry.id === "recording.recording.start")?.availability), () => undefined);
  }, []);
  useLiveEvents(["recording.recording.*", MEET_EVENTS.messagePosted], useCallback((event: EventEnvelope) => {
    if (event.type === MEET_EVENTS.messagePosted) { if (event.actorid !== you?.user.id) setUnread((count) => count + 1); return; }
    readRecordings();
  }, [readRecordings, you?.user.id]));
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined);
    try { await work(); } catch (error) { setProblem(error instanceof CapabilityRefusal || error instanceof Error ? error.message : String(error)); }
  };
  const toggleAudio = () => act(async () => {
    if (state.local.audio) return session.setAudio(false);
    let track = state.local.stream?.getAudioTracks().find((entry) => entry.readyState === "live");
    if (!track) { track = await captureOne("audio"); state.local.stream?.addTrack(track); }
    await session.setAudio(true, track);
  });
  const toggleVideo = () => act(async () => {
    if (state.local.video) {
      await session.setVideo(false);
      state.local.stream?.getVideoTracks().forEach((track) => { track.stop(); state.local.stream?.removeTrack(track); });
      return;
    }
    const track = await captureOne("video", undefined, phone ? facing : undefined);
    state.local.stream?.addTrack(track);
    await session.setVideo(true, track);
  });
  const switchCamera = () => act(async () => {
    const next = facing === "user" ? "environment" : "user";
    const track = await captureOne("video", undefined, next);
    const stream = new MediaStream([...(state.local.stream?.getAudioTracks() ?? []), track]);
    state.local.stream?.getVideoTracks().forEach((old) => old.stop());
    await session.replace("camera", track, stream);
    setFacing(next);
  });
  const toggleShare = () => act(async () => { await session.share(state.local.screen ? undefined : await captureScreen()); });
  const leave = async () => { await session.leave(); };
  const recording = recordings?.find((entry) => ["requested", "starting", "recording"].includes(entry.state));
  const record = () => act(async () => {
    if (recording) await callCapability("recording.recording.stop", { recording: recording.id });
    else await callCapability("recording.recording.start", { call: snapshot.call.id });
    readRecordings();
  });
  const recordWhy = recordings === undefined || !recorder ? t("meet.more.recordMissing") : recorder.state !== "ready" ? recorder.reason : !host ? t("meet.more.recordHosts") : undefined;
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(now);
  const title = meeting?.code ?? snapshot.call.title ?? call?.title ?? "";
  const tiles = present.length;
  const remoteOf = (participant: ParticipantView) => state.remote.filter((entry) => entry.participant === participant.id);
  return <div className="mc" data-testid="call">
    {state.media.state !== "ready" && state.media.state !== "connecting" && <div className="mc-banner" role="status">{t("meet.call.noMedia")} {state.media.reason}</div>}
    {(state.phase === "reconnecting" || state.connection === "reconnecting") && <div className="mc-banner mc-banner-warn" role="status">{t("meet.call.reconnectingYou")}</div>}
    {state.stopped && <div className="mc-banner" role="status">{t("meet.call.stoppedBy", { name: state.stopped.by })}</div>}
    {recording && <div className="mc-recording" role="status"><Recording size={16}/>{t("meet.call.recording")}</div>}
    {problem && <div className="mc-banner mc-banner-warn" role="alert">{problem}</div>}
    <div className={`mc-stage ${panel ? "with-panel" : ""}`}>
      {ringing && tiles <= 1 ? <div className="mc-ringing" role="status">
        {snapshot.invitations.filter((entry) => entry.state === "offered").map((entry) => <Avatar key={entry.invitee.id} name={entry.invitee.name} size={96}/>)}
        <p>{t("meet.call.calling", { names: snapshot.invitations.filter((entry) => entry.state === "offered").map((entry) => entry.invitee.name).join(", ") })}</p>
      </div> : screens.length ? <div className="mc-presenting">
        <ScreenTile {...screens[0]}/>
        <div className="mc-strip">{present.map((entry) => <Tile key={entry.id} participant={entry} you={entry.id === you?.id} media={remoteOf(entry)} stream={state.local.stream}/>)}</div>
      </div> : <div className="mc-grid" style={{ gridTemplateColumns: `repeat(${columnsFor(tiles, phone)}, minmax(0, 1fr))` }}>
        {present.map((entry) => <Tile key={entry.id} participant={entry} you={entry.id === you?.id} media={remoteOf(entry)} stream={state.local.video ? state.local.stream : undefined}/>)}
      </div>}
      {panel && <aside className="mc-panel" aria-label={t(`meet.panel.${panel}`)}>
        <header><h2>{t(`meet.panel.${panel}`)}</h2><button type="button" onClick={() => setPanel(undefined)} aria-label={t("meet.close")} title={t("meet.close")}><X size={24}/></button></header>
        {panel === "people" && <People snapshot={snapshot} host={host} may={may}/>}
        {panel === "chat" && <Chat call={snapshot.call.id}/>}
        {panel === "info" && <Details meeting={meeting} call={snapshot.call}/>}
        {panel === "host" && <Host snapshot={snapshot}/>}
        {panel === "settings" && <DeviceSettings session={session} state={state} phone={phone}/>}
      </aside>}
    </div>
    {host && waiting.length > 0 && panel !== "people" && <div className="mc-knock" role="status">
      <span>{t("meet.call.waiting", { count: waiting.length, name: waiting[0].user.name })}</span>
      <button type="button" onClick={() => setPanel("people")}>{t("meet.call.view")}</button>
    </div>}
    <footer className="mc-bar">
      {!phone && <div className="mc-bar-start"><span>{clock}</span><span className="mc-divider" aria-hidden="true"/><span>{title}</span></div>}
      <div className="mc-controls">
        <button type="button" className={`mc-button ${state.local.audio ? "" : "off"}`} onClick={toggleAudio} disabled={!may("media.publishAudio") && !state.local.audio}
          aria-label={state.local.audio ? t("meet.control.micOff") : t("meet.control.micOn")} title={!may("media.publishAudio") ? t("meet.control.micNotAllowed") : state.local.audio ? t("meet.control.micOff") : t("meet.control.micOn")} aria-pressed={!state.local.audio}>
          {state.local.audio ? <Mic size={24}/> : <MicOff size={24}/>}
        </button>
        <button type="button" className={`mc-button ${state.local.video ? "" : "off"}`} onClick={toggleVideo} disabled={!may("media.publishVideo") && !state.local.video}
          aria-label={state.local.video ? t("meet.control.cameraOff") : t("meet.control.cameraOn")} title={!may("media.publishVideo") ? t("meet.control.cameraNotAllowed") : state.local.video ? t("meet.control.cameraOff") : t("meet.control.cameraOn")} aria-pressed={!state.local.video}>
          {state.local.video ? <Video size={24}/> : <VideoOff size={24}/>}
        </button>
        {phone && <button type="button" className="mc-button" onClick={switchCamera} disabled={!state.local.video} aria-label={t("meet.control.switchCamera")} title={t("meet.control.switchCamera")}><SwitchCamera size={24}/></button>}
        {!phone && <button type="button" className="mc-round" disabled aria-label={t("meet.control.captions")} title={t("meet.control.captionsWhy")}><Captions size={24}/></button>}
        <button type="button" className={`mc-round ${you?.hand ? "on" : ""}`} onClick={() => act(() => callCapability("rtc.participant.hand", { call: snapshot.call.id, raised: !you?.hand }))}
          aria-label={you?.hand ? t("meet.control.lowerHand") : t("meet.control.raiseHand")} title={you?.hand ? t("meet.control.lowerHand") : t("meet.control.raiseHand")} aria-pressed={Boolean(you?.hand)}><Hand size={24}/></button>
        {!phone && <button type="button" className={`mc-round ${state.local.screen ? "on" : ""}`} onClick={toggleShare} disabled={!may("media.publishScreen") || state.media.state !== "ready"}
          aria-label={state.local.screen ? t("meet.control.stopPresenting") : t("meet.control.present")} title={state.media.state !== "ready" ? t("meet.call.noMedia") : !may("media.publishScreen") ? t("meet.control.presentNotAllowed") : state.local.screen ? t("meet.control.stopPresenting") : t("meet.control.present")}>
          {state.local.screen ? <ScreenShareOff size={24}/> : <ScreenShare size={24}/>}
        </button>}
        <div className="mc-more">
          <button type="button" className="mc-round" onClick={() => setMore(!more)} aria-haspopup="menu" aria-expanded={more} aria-label={t("meet.control.more")} title={t("meet.control.more")}><EllipsisVertical size={24}/></button>
          {more && <div className="mc-menu" role="menu" onClick={() => setMore(false)}>
            <button type="button" role="menuitem" onClick={record} disabled={Boolean(recordWhy)} title={recordWhy}><Recording size={20}/>{recording ? t("meet.more.stopRecording") : t("meet.more.record")}</button>
            <button type="button" role="menuitem" onClick={() => setPanel("settings")}><Settings size={20}/>{t("meet.panel.settings")}</button>
            {phone && <button type="button" role="menuitem" onClick={() => setPanel("people")}><Users size={20}/>{t("meet.panel.people")}</button>}
            {phone && <button type="button" role="menuitem" onClick={() => setPanel("chat")}><MessageSquareText size={20}/>{t("meet.panel.chat")}</button>}
            {phone && <button type="button" role="menuitem" onClick={() => setPanel("info")}><Info size={20}/>{t("meet.panel.info")}</button>}
            {host && phone && <button type="button" role="menuitem" onClick={() => setPanel("host")}><HostControls size={20}/>{t("meet.panel.host")}</button>}
            {host && <button type="button" role="menuitem" onClick={() => act(() => callCapability("rtc.call.end", { call: snapshot.call.id }))}><PhoneOff size={20}/>{t("meet.more.endForAll")}</button>}
          </div>}
        </div>
        <button type="button" className="mc-leave" onClick={leave} aria-label={t("meet.control.leave")} title={t("meet.control.leave")}><PhoneOff size={24}/></button>
      </div>
      {!phone && <div className="mc-bar-end">
        <button type="button" className={`mc-icon ${panel === "info" ? "on" : ""}`} onClick={() => setPanel(panel === "info" ? undefined : "info")} aria-label={t("meet.panel.info")} title={t("meet.panel.info")}><Info size={24}/></button>
        <button type="button" className={`mc-icon ${panel === "people" ? "on" : ""}`} onClick={() => setPanel(panel === "people" ? undefined : "people")} aria-label={t("meet.panel.people")} title={t("meet.panel.people")}>
          <Users size={24}/><span className="mc-count">{present.length}</span>
        </button>
        <button type="button" className={`mc-icon ${panel === "chat" ? "on" : ""}`} onClick={() => { setPanel(panel === "chat" ? undefined : "chat"); setUnread(0); }} aria-label={t("meet.panel.chat")} title={t("meet.panel.chat")}>
          <MessageSquareText size={24}/>{unread > 0 && panel !== "chat" && <span className="mc-dot" aria-hidden="true"/>}
        </button>
        {host && <button type="button" className={`mc-icon ${panel === "host" ? "on" : ""}`} onClick={() => setPanel(panel === "host" ? undefined : "host")} aria-label={t("meet.panel.host")} title={t("meet.panel.host")}><HostControls size={24}/></button>}
      </div>}
    </footer>
  </div>;
}

function People({ snapshot, host, may }: { snapshot: CallSnapshot; host: boolean; may(action: string): boolean }) {
  const t = useT();
  const [problem, setProblem] = useState<string>();
  const [members, setMembers] = useState<{ userId: string; name: string }[]>();
  const [adding, setAdding] = useState(false);
  const act = async (work: () => Promise<unknown>) => { setProblem(undefined); try { await work(); } catch (error) { setProblem(errorText(error)); } };
  const call = snapshot.call.id;
  const waiting = snapshot.participants.filter((entry) => entry.admission === "waiting");
  const inCall = snapshot.participants.filter((entry) => entry.admission === "admitted");
  const invited = snapshot.invitations.filter((entry) => entry.state === "offered");
  useEffect(() => {
    if (adding && !members) void callCapability<{ userId: string; name: string; state: string }[]>("organization.member.list", {}).then((list) => setMembers(list.filter((entry) => entry.state === "active")), () => setMembers([]));
  }, [adding, members]);
  return <div className="mp">
    {may("call.invite") && snapshot.call.mode !== "direct" && <button type="button" className="mp-add" onClick={() => setAdding(!adding)}><UserPlus size={20}/>{t("meet.people.add")}</button>}
    {adding && <ul className="mp-pick">{(members ?? []).filter((member) => !snapshot.participants.some((entry) => entry.user.id === member.userId && entry.admission === "admitted")).map((member) =>
      <li key={member.userId}><span>{member.name}</span><button type="button" onClick={() => act(() => callCapability("rtc.call.invite", { call, users: [member.userId] }))}>{t("meet.people.ring")}</button></li>)}</ul>}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
    {host && waiting.length > 0 && <section>
      <h3>{t("meet.people.waiting")}</h3>
      <ul>{waiting.map((entry) => <li key={entry.id} className="mp-person">
        <Avatar name={entry.user.name} picture={entry.user.picture} size={32}/><span>{entry.user.name}</span>
        <button type="button" className="mp-deny" onClick={() => act(() => callCapability("rtc.participant.admit", { call, participant: entry.id, admit: false }))}>{t("meet.people.deny")}</button>
        <button type="button" className="mp-admit" onClick={() => act(() => callCapability("rtc.participant.admit", { call, participant: entry.id, admit: true }))}>{t("meet.people.admit")}</button>
      </li>)}</ul>
    </section>}
    <section>
      <h3>{t("meet.people.inCall")}</h3>
      <ul>{inCall.map((entry) => <li key={entry.id} className="mp-person">
        <Avatar name={entry.user.name} picture={entry.user.picture} size={32}/>
        <span>{entry.user.name}{entry.id === snapshot.you.participant ? ` (${t("meet.call.you")})` : ""}<small>{entry.role === "participant" ? "" : t(`meet.role.${entry.role}`)}{entry.endpoints.length > 1 ? ` · ${t("meet.people.devices", { count: entry.endpoints.length })}` : ""}</small></span>
        {host && entry.id !== snapshot.you.participant && <>
          <button type="button" className="mp-icon" onClick={() => act(() => callCapability("rtc.participant.restrict", { call, participant: entry.id, stop: ["audio"] }))} aria-label={t("meet.people.mute", { name: entry.user.name })} title={t("meet.people.mute", { name: entry.user.name })}><MicOff size={20}/></button>
          {entry.role !== "host" && <button type="button" className="mp-icon" onClick={() => act(() => callCapability("rtc.participant.remove", { call, participant: entry.id }))} aria-label={t("meet.people.remove", { name: entry.user.name })} title={t("meet.people.remove", { name: entry.user.name })}><X size={20}/></button>}
        </>}
      </li>)}</ul>
    </section>
    {invited.length > 0 && <section>
      <h3>{t("meet.people.invited")}</h3>
      <ul>{invited.map((entry) => <li key={entry.invitee.id} className="mp-person"><Avatar name={entry.invitee.name} size={32}/><span>{entry.invitee.name}<small>{t("meet.people.ringing")}</small></span></li>)}</ul>
    </section>}
  </div>;
}

interface Message { id: string; author: { id: string; name: string }; text: string; at: number }

function Chat({ call }: { call: string }) {
  const t = useT();
  const locale = useLocale();
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string>();
  const end = useRef<HTMLDivElement>(null);
  const read = useCallback(() => { void callCapability<{ messages: Message[] }>("meet.message.list", { call }).then((answer) => setMessages(answer.messages), () => undefined); }, [call]);
  useEffect(read, [read]);
  useLiveEvents([MEET_EVENTS.messagePosted], useCallback((event: EventEnvelope) => { if (event.subject === call) read(); }, [call, read]), read);
  useEffect(() => end.current?.scrollIntoView?.({ block: "end" }), [messages]);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    try { await callCapability("meet.message.post", { call, text }); setText(""); read(); } catch (error) { setProblem(errorText(error)); }
  };
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  return <div className="mm">
    <p className="mm-note">{t("meet.chat.note")}</p>
    <ol className="mm-list">{messages.map((message) => <li key={message.id}><strong>{message.author.name}</strong><time>{time.format(message.at)}</time><p>{message.text}</p></li>)}<div ref={end}/></ol>
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
    <form className="mm-send" onSubmit={send}>
      <input value={text} onChange={(event) => setText(event.target.value)} placeholder={t("meet.chat.placeholder")} aria-label={t("meet.chat.placeholder")} maxLength={4000}/>
      <button type="submit" disabled={!text.trim()} aria-label={t("meet.chat.send")} title={t("meet.chat.send")}>{t("meet.chat.send")}</button>
    </form>
  </div>;
}

function Details({ meeting, call }: { meeting?: MeetingView; call: CallView }) {
  const t = useT();
  const link = meeting ? `${location.origin}${location.pathname}#/meet/${meeting.code}` : `${location.origin}${location.pathname}#/meet/call/${call.id}`;
  return <div className="mi">
    <h3>{t("meet.info.joining")}</h3>
    <p className="mi-link">{link}</p>
    <button type="button" className="mi-copy" onClick={() => void navigator.clipboard?.writeText(link)}><Copy size={20}/>{t("meet.info.copy")}</button>
    {meeting && <p className="mi-code">{t("meet.info.code", { code: meeting.code })}</p>}
    <p className="mi-note">{t("meet.info.files")}</p>
  </div>;
}

/** Settings: another microphone or camera, in place of the one in use, without leaving the call (RTC-010). */
function DeviceSettings({ session, state, phone }: { session: CallSession; state: CallState; phone: boolean }) {
  const t = useT();
  const [devices, setDevices] = useState<Devices>({ microphones: [], cameras: [], speakers: [] });
  const [problem, setProblem] = useState<string>();
  useEffect(() => { void listDevices().then(setDevices); return watchDevices(() => void listDevices().then(setDevices)); }, []);
  const current = (kind: "audio" | "video") => state.local.stream?.getTracks().find((track) => track.kind === kind)?.getSettings().deviceId ?? "";
  const choose = async (kind: "audio" | "video", device: string) => {
    setProblem(undefined);
    try {
      const track = await captureOne(kind, device);
      const old = state.local.stream?.getTracks().filter((entry) => entry.kind === kind) ?? [];
      const stream = new MediaStream([...(state.local.stream?.getTracks().filter((entry) => entry.kind !== kind) ?? []), track]);
      if (kind === "audio") track.enabled = state.local.audio;
      await session.replace(kind === "audio" ? "microphone" : "camera", track, stream);
      old.forEach((entry) => entry.stop());
    } catch (error) { setProblem(errorText(error)); }
  };
  return <div className="mhc">
    <label className="mhc-row"><span><Mic size={20}/>{t("meet.green.microphone")}</span>
      <select value={current("audio")} onChange={(event) => void choose("audio", event.target.value)} aria-label={t("meet.green.microphone")}>
        {devices.microphones.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("meet.green.microphone")}</option>)}
      </select></label>
    {!phone && <label className="mhc-row"><span><Video size={20}/>{t("meet.green.camera")}</span>
      <select value={current("video")} onChange={(event) => void choose("video", event.target.value)} aria-label={t("meet.green.camera")} disabled={!state.local.video}>
        {devices.cameras.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("meet.green.camera")}</option>)}
      </select></label>}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </div>;
}

function Host({ snapshot }: { snapshot: CallSnapshot }) {
  const t = useT();
  const [problem, setProblem] = useState<string>();
  const policy = snapshot.call.policy;
  const update = async (change: Record<string, unknown>) => {
    setProblem(undefined);
    try { await callCapability("rtc.call.update", { call: snapshot.call.id, ...change }); } catch (error) { setProblem(errorText(error)); }
  };
  const toggles: [string, "screen" | "audio" | "video"][] = [["meet.host.screen", "screen"], ["meet.host.audio", "audio"], ["meet.host.video", "video"]];
  return <div className="mhc">
    <p>{t("meet.host.intro")}</p>
    <label className="mhc-row"><span><Lock size={20}/>{t("meet.host.lock")}</span>
      <input type="checkbox" role="switch" checked={policy.locked} onChange={(event) => void update({ locked: event.target.checked })} aria-label={t("meet.host.lock")}/></label>
    <h3>{t("meet.host.letEveryone")}</h3>
    {toggles.map(([label, kind]) => <label key={kind} className="mhc-row"><span>{t(label)}</span>
      <input type="checkbox" role="switch" checked={policy.publish[kind] === "everyone"} onChange={(event) => void update({ publish: { [kind]: event.target.checked ? "everyone" : "hosts" } })} aria-label={t(label)}/></label>)}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </div>;
}

