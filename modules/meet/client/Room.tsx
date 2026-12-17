import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { displayDateFormatter } from "@open-workspace/client-core/model";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { DriveLinkCards } from "@open-workspace/client-core/files/DriveLinkCards";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useSession } from "@open-workspace/client-core/account";
import { useDecisionIdentity } from "@open-workspace/client-core/decision-identity";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { inCall, setInCall, watchInCall } from "@open-workspace/client-core/capture/call-presence";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { canFloat, openFloating, whenAutomatic, type Floating } from "@open-workspace/client-core/floating";
import { release, useKeptPlaced } from "@open-workspace/client-core/kept";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { Menu, type MenuEntry } from "@open-workspace/client-core/ui/Menu";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText, Modal, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { Bell, BellOff, BlurOn, BookOpen, ChartColumn, Check, ChevronDown, ChevronUp, ClipboardList, Copy, EllipsisVertical, FileText, Hand, Image as BackgroundIcon, Info, Lock, Maximize, MessageSquare, Mic, MicOff, Minus, Monitor, PhoneOff, PictureInPicture, ScreenRecord, ScreenShare, Search, Settings, ShieldCheck, SwitchCamera, UserPlus, Users, Video, VideoOff, Volume2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { actionOfSource, hosts, supportsPersonalAgent, type CallAction, type CallSnapshot, type CallView, type JoinAnswer, type ListeningState } from "@open-workspace/core/call";
import type { RaisedHand } from "@open-workspace/core/call-invitations";
import type { EventEnvelope } from "@open-workspace/core/event";
import { loadMediaDevice } from "./call/device";
import { audioConstraints, canShareScreen, capture, captureSource, listDevices, videoConstraints, watchDevices, type DeviceProblem, type Devices } from "./call/devices";
import { createLocalMedia, type LocalChoice, type LocalMedia, type LocalMediaState } from "./call/local";
import { createRosterRefresh, participantCount, stageTiles } from "./call/roster";
import { startCallMedia, type CallMedia, type CallMediaState } from "./call/session";
import { CALL_SLOT, keptCall } from "./call/kept";
import { isSoundChannelEnabled, playWorkspaceSound, setSoundChannelEnabled, startWorkspaceSoundLoop, subscribeSoundChannel } from "@open-workspace/client-core/sound";
import { diffCallSoundEvents, shouldPlayRingback } from "./call/sound-effects";
import { MiniCall } from "./MiniCall";
import { FloatingCall, type FloatingTile } from "./FloatingCall";
import { floatingChoice, opensOnSharing, opensOnTabSwitch } from "./call/floating-choice";
import { BackgroundPanel, BackgroundPreview, BackgroundStatus, useEffects } from "./Backgrounds";
import { createBackgrounds, type Backgrounds } from "./call/background";
import { MeetSettings } from "./MeetSettings";
import { createNoisePreference, type NoisePreference, type OpenMicrophone } from "./call/noise";
import { useMediaPreferences, videoFilterOf, type MediaPreferencesState } from "./call/enhancement";
import { NoiseCancellation } from "./NoiseCancellation";
import { AudioEnhancementControl, VideoEnhancementControls } from "./MediaEnhancements";
import { MicrophoneLevel, routeSpeaker, SpeakerTest } from "./AudioCheck";
import { LobbyNetworkCheck } from "./NetworkCheck";
import { hasTurnRelayServer } from "./call/network-check";
import { AssistantPanel } from "./AssistantPanel";
import { LobbyNotes, LobbyPeople } from "./LobbyDetails";
import { Avatar, MEET_EVENTS, type MeetingView } from "./common";
import { recordingQualities, type RecordingQuality } from "@open-workspace/core/call-artifacts";
import { go } from "./Meet";
import { AttendanceControl } from "./Attendance";
import { MeetingRecordings, RecordingPanel, RecordingPill, useCallRecording } from "./Recording";
import { MeetingAgent } from "./MeetingAgent";
import { CaptionBand, CaptionTranslationControl, useCallCaptions } from "./Captions";
import { LIVE_TRANSLATION_BOUNDS } from "@open-workspace/core/call-translation";
import { ActivitiesPanel, BreakoutBanner, ReactionsButton, ReactionsOverlay, useCallBreakout, useCallReactions } from "./Interaction";
import { createFileAppearance, PresentationStage, PresentFileDialog, usePresentedFile } from "./Presentation";
import { AgentHostActBanner, AgentMark, AgentPerson, AgentPill, AgentTile, HostingAgentControls, ListeningPill, LobbyAgent, LobbyListening, PendingHostConfirmations, useHostingAgent, type HostingAgent } from "./AgentTile";
import { AfterMeetingControls, MinutesPosts } from "./AfterMeeting";
import { AgendaPanel, AgendaPill, useCallAgenda } from "./AgendaPanel";
import { SourcesPanel } from "./SourcesPanel";
import type { AgentState, CallLiveMessage } from "@open-workspace/core/call-agent";

interface Props {
  kind: "meeting" | "call"; id: string; answer?: boolean; phone: boolean;
  /** The key the shell holds this room by (Meet.tsx), when it is held above the routes (RTC-063). */
  keptKey?: string;
  /** Remove the embedded placement without leaving an active call. */
  dismiss?(): void;
  /** Claim the window requested by Chat while the click still had user activation. */
  takeFloating?(): Floating | undefined;
}

const panelIcons = {
  effects: BackgroundIcon, assistant: AgentEntryMark, agenda: ClipboardList, sources: BookOpen,
  people: Users, chat: MessageSquare, activities: ChartColumn, info: Info, host: ShieldCheck, recording: ScreenRecord,
};

function HangUp({ mayEnd, leave }: { mayEnd: boolean; leave(everyone?: boolean): Promise<void> }) {
  const t = useT();
  const title = useId();
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const close = () => setChoosing(false);
  async function finish(everyone: boolean) {
    close();
    setBusy(true);
    try { await leave(everyone); }
    finally { setBusy(false); }
  }
  const label = t("meet.control.leave");
  return <>
    <button type="button" className="mc-leave" aria-label={label} aria-haspopup={mayEnd ? "dialog" : undefined}
      disabled={busy} onClick={() => mayEnd ? setChoosing(true) : void finish(false)}><PhoneOff size={24}/></button>
    {choosing && mayEnd && <Modal className="mc-hangup" labelledBy={title} onClose={close}>
      <header>
        <h2 id={title}>{t("meet.hangup.title")}</h2>
        <button type="button" className="mc-settings-close" aria-label={t("meet.close")} onClick={close}><X size={24}/></button>
      </header>
      <div className="mc-hangup-actions">
        <button type="button" onClick={() => void finish(false)}>{t("meet.hangup.leave")}</button>
        <button type="button" className="mc-end" onClick={() => void finish(true)}>{t("meet.more.endForAll")}</button>
      </div>
    </Modal>}
  </>;
}

export default function Room(props: Props) {
  const session = useSession();
  const t = useT();
  const placed = useKeptPlaced(CALL_SLOT) || !props.keptKey;
  // Away from its page a room that is not in a call has nothing to show and lets go, as ScopedRoom does.
  const signedOut = session !== undefined && !session?.principal?.workspace;
  useEffect(() => { if (props.keptKey && !placed && signedOut) release(CALL_SLOT, props.keptKey); }, [props.keptKey, placed, signedOut]);
  if (!placed && signedOut) return null;
  if (session === undefined) return <div className="mg-wait" role="status">{t("meet.room.joining")}</div>;
  const principal = session?.principal;
  if (!principal?.workspace) return <Ended title={t("meet.ended.failed")}/>;
  const scope = JSON.stringify([principal.workspace.id, principal.user.id, props.kind, props.id]);
  return <ScopedRoom key={scope} {...props} storageKey={`meet.endpoint.${scope}`}/>;
}

function ScopedRoom({ kind, id, answer, phone, keptKey, storageKey, dismiss, takeFloating }: Props & { storageKey: string }) {
  const t = useT();
  // Held by the shell, the room goes on while the person is elsewhere in the workspace, and stands in the dock (RTC-063).
  const placed = useKeptPlaced(CALL_SLOT) || !keptKey;
  const account = useSession();
  const [meeting, setMeeting] = useState<MeetingView>();
  const [joined, setJoined] = useState<JoinAnswer>();
  const [roster, setSnapshot] = useState<CallSnapshot & { stage: boolean }>();
  const [problem, setProblem] = useState<string>();
  const [ended, setEnded] = useState<string>();
  const compact = placed && !!dismiss;
  useEffect(() => {
    if (compact && (ended === "meet.ended.left" || ended === "meet.ended.ended")) dismiss();
  }, [ended, compact, dismiss]);
  const [joining, setJoining] = useState(false);
  const [panel, setPanel] = useState<keyof typeof panelIcons>();
  const [presentDialog, setPresentDialog] = useState<boolean | string>(false);
  const showLecture = useCallback((title: string) => setPresentDialog(current => current || title), []);
  const [sourcesTick, setSourcesTick] = useState(0);
  const [translationOpen, setTranslationOpen] = useState(false);
  const [relayOnly, setRelayOnly] = useState(false);
  const [bookmarkOpen, setBookmarkOpen] = useState(false);
  const [bookmarkNote, setBookmarkNote] = useState("");
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [bookmarkSaved, setBookmarkSaved] = useState(false);
  const decisionIdentity = useDecisionIdentity({ type: ["meet", "meeting"].join("."), id: meeting?.id ?? id });
  const pending = useRef(false);
  const valid = useRef(true);
  useEffect(() => { valid.current = true; return () => { valid.current = false; }; }, []);
  const reading = useRef(0);
  const loading = useRef(false);
  const [readError, setReadError] = useState<string>();
  const inLobby = kind === "meeting" && !joined && !ended;
  const loadMeeting = useCallback(() => {
    if (kind !== "meeting") return;
    const request = ++reading.current;
    loading.current = true;
    void callCapability<{ meeting: MeetingView }>("meet.meeting.get", { code: id, lobby: inLobby })
      .then(result => {
        if (!valid.current || request !== reading.current) return;
        setReadError(undefined);
        setMeeting(result.meeting);
      }, error => {
        if (!valid.current || request !== reading.current) return;
        // A missed refresh should hide stale identities without tearing down a working preview.
        setMeeting(previous => previous && { ...previous, lobby: undefined });
        setReadError(errorText(error));
      }).finally(() => { if (request === reading.current) loading.current = false; });
  }, [kind, id, inLobby]);
  useEffect(loadMeeting, [loadMeeting]);
  // Pre-join viewers do not receive the call's private participant events.
  useEffect(() => {
    if (!inLobby) return;
    const refresh = () => { if (!document.hidden && !loading.current) loadMeeting(); };
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [inLobby, loadMeeting]);
  const updateLobby = (next: MeetingView) => {
    reading.current++;
    loading.current = false;
    setMeeting(previous => previous?.call?.id && previous.call.id === next.call?.id
      ? { ...next, lobby: previous.lobby } : next);
  };
  useLiveEvents(["meet.listening.*", "meet.agent.*", MEET_EVENTS.meetings, MEET_EVENTS.attendeeAgentChanged, MEET_EVENTS.hostDelegated, MEET_EVENTS.externalInvited], loadMeeting, loadMeeting);

  const enter = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setJoining(true);
    try {
      let saved: { call?: string; endpoint?: string } = {};
      try { saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") ?? {}; } catch { /* Older clients stored an unscoped endpoint. */ }
      let activeCall = id;
      if (kind === "meeting" && saved.endpoint) {
        activeCall = (await callCapability<{ meeting: MeetingView }>("meet.meeting.get", { code: id })).meeting.call?.id ?? "";
      }
      const endpoint = activeCall === saved.call ? saved.endpoint : undefined;
      const options = { clientKind: phone ? "phone-page" : "page", ...(endpoint ? { endpoint } : {}) };
      let result: JoinAnswer;
      if (kind === "meeting") result = (await callCapability<{ join: JoinAnswer }>("meet.session.join", { code: id, ...options })).join;
      else if (answer && !endpoint) result = await callCapability<JoinAnswer>("rtc.call.answer", { call: id, accept: true, ...options });
      else result = await callCapability<JoinAnswer>("rtc.call.join", { call: id, ...options });
      if (!valid.current) return;
      if (result.endpoint) sessionStorage.setItem(storageKey, JSON.stringify({ call: result.call.id, endpoint: result.endpoint }));
      if (result.admission.outcome === "deny") setEnded("meet.ended.denied");
      else setJoined(result);
    } catch (error) { if (valid.current) setProblem(errorText(error)); }
    finally { pending.current = false; if (valid.current) setJoining(false); }
  }, [kind, id, phone, storageKey, answer]);
  // Expanding a call changes the page's answer flag, but the same endpoint is already in the room.
  useEffect(() => { if (kind === "call" && !joined && !ended) void enter(); }, [kind, enter, joined, ended]);

  const call = joined?.call.id;
  const [notesRequested, setNotesRequested] = useState<string>();
  // Whether the call is recorded, for everyone in it, where the recording module is installed (R5; RTC-037).
  const recording = useCallRecording(joined?.admission.outcome === "admit" ? call : undefined);
  // The agent that hosts the call, where one does (MA1): read again with every change of the call.
  const [revision, setRevision] = useState(0);
  const hosting = useHostingAgent(kind === "meeting" && joined?.admission.outcome === "admit" && !ended ? { call } : undefined, revision);
  const hostParticipant = hosting.agent?.participant;
  const snapshot = useMemo(() => {
    if (!roster || !hostParticipant) return roster;
    const participants = roster.participants.map(person => person.id === hostParticipant.id
      ? { ...person, user: { ...person.user, name: hostParticipant.user.name } } : person);
    return { ...roster, participants };
  }, [roster, hostParticipant]);
  const agendaState = useCallAgenda(kind === "meeting" && joined?.admission.outcome === "admit" && !ended ? { call } : undefined, revision);
  const refreshHosting = hosting.refresh;
  // Live listening state and agent states pushed over the call's signaling channel, beside the snapshot (MA1, MA2).
  const [liveListening, setLiveListening] = useState<ListeningState[]>();
  const [liveAgentStates, setLiveAgentStates] = useState<Record<string, AgentState>>({});
  const [listeningChange, setListeningChange] = useState<{ entry: ListeningState; stopped: boolean }>();
  const previousListening = useRef<ListeningState[] | undefined>(undefined);
  const stage = kind === "meeting" && panel !== "people" && panel !== "activities" && panel !== "host";
  const requestedStage = useRef(stage);
  requestedStage.current = stage;
  const readRoster = useCallback(async () => {
    if (!call || ended || !valid.current) return;
    try {
      const next = await callCapability<CallSnapshot>("rtc.call.get", { call, ...(stage && { stage }) });
      if (!valid.current || requestedStage.current !== stage) return;
      const own = next.participants.find((person) => person.id === next.you.participant);
      if (next.call.state === "ended" || next.call.state === "failed") setEnded("meet.ended.ended");
      else if (own?.admission === "removed") setEnded("meet.ended.removed");
      else if (own?.admission === "denied") setEnded("meet.ended.denied");
      else if (joined?.admission.outcome === "wait" && own?.admission === "admitted") await enter();
      setSnapshot({ ...next, stage });
      setLiveListening(undefined);
      setLiveAgentStates({});
      setRevision(next.call.revision);
      return next.participants.length;
    } catch (error) {
      if (!valid.current) return;
      if (error instanceof CapabilityRefusal && ["unauthenticated", "forbidden", "not_found"].includes(error.code)) {
        setEnded("meet.ended.accessChanged"); setSnapshot(undefined); setJoined(undefined); setPanel(undefined);
      } else setProblem(errorText(error));
    }
  }, [call, ended, joined?.admission.outcome, enter, stage]);
  const { refresh, poll, event: rosterEvent } = useMemo(() => createRosterRefresh(readRoster), [readRoster]);
  useEffect(() => { if (ended) sessionStorage.removeItem(storageKey); }, [ended, storageKey]);

  // After a lost connection the same device joins again, for a new grant (RTC-034).
  const endpointId = joined?.endpoint;
  const rejoin = useCallback(async () => {
    if (!call || !endpointId) return undefined;
    const options = { clientKind: phone ? "phone-page" : "page", endpoint: endpointId };
    const again = kind === "meeting" ? (await callCapability<{ join: JoinAnswer }>("meet.session.join", { code: id, ...options })).join
      : await callCapability<JoinAnswer>("rtc.call.join", { call, ...options });
    return again.grant ? { grant: again.grant, mediaEpoch: again.call.mediaEpoch } : undefined;
  }, [call, endpointId, kind, id, phone]);
  // Captions this person reads for themselves (MA2), ephemeral reactions & breakouts (MA7), plus live listening and agent state notices.
  const activeCall = joined?.admission.outcome === "admit" && !ended ? call : undefined;
  const sounds = useSyncExternalStore(subscribeMeetingSounds, meetingSounds);
  const previousCall = useRef<string | undefined>(undefined);
  const previousSnapshot = useRef<CallSnapshot | undefined>(undefined);
  useEffect(() => {
    if (activeCall === previousCall.current) return;
    previousCall.current = activeCall;
    previousSnapshot.current = undefined;
    playWorkspaceSound(activeCall ? "call-join" : "call-leave");
  }, [activeCall]);

  const ringback = shouldPlayRingback(kind, snapshot, Boolean(activeCall));
  useEffect(() => {
    if (ringback) return startWorkspaceSoundLoop("call-ringback");
  }, [ringback]);
  useEffect(() => {
    if (!snapshot || !activeCall) return;
    const cues = diffCallSoundEvents(previousSnapshot.current, snapshot, snapshot.you.participant, snapshot.you.actions.includes("call.admit"));
    previousSnapshot.current = snapshot;
    for (const cue of cues) playWorkspaceSound(cue);
  }, [snapshot, activeCall]);

  const myUserId = account?.principal?.user.id;
  useLiveEvents([MEET_EVENTS.messagePosted], useCallback((event: EventEnvelope) => {
    if (activeCall && event.subject === activeCall && panel !== "chat" && event.actorid !== myUserId) playWorkspaceSound("call-chat");
  }, [activeCall, panel, myUserId]));

  const recordingState = recording.status?.recording?.state;
  const wasRecording = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (!activeCall || !recording.status) { wasRecording.current = undefined; return; }
    const active = recordingState === "starting" || recordingState === "recording";
    if (wasRecording.current !== undefined && active !== wasRecording.current) {
      playWorkspaceSound(active ? "call-record-start" : "call-record-stop");
    }
    wasRecording.current = active;
  }, [activeCall, recording.status, recordingState]);
  // The workspace knows this person is in a call while they are: their own screen recording waits (CHAT-168).
  useEffect(() => {
    if (!activeCall) return;
    setInCall(true);
    const gone = () => setInCall(false);
    window.addEventListener("pagehide", gone);
    return () => { window.removeEventListener("pagehide", gone); setInCall(false); };
  }, [activeCall]);
  // The page of another meeting offers to go back to this one or to leave it, rather than replacing it (RTC-063).
  const leaving = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!activeCall || !keptKey) return;
    keptCall.set({ key: keptKey, href: kind === "meeting" ? `#/meet/${id}` : `#/meet/call/${id}`, leave: () => leaving.current() });
    return () => keptCall.clear(keptKey);
  }, [activeCall, keptKey, kind, id]);
  // Away from its page, a room that is not in a call has nothing to keep: the shell lets go of it.
  useEffect(() => { if (keptKey && !placed && !activeCall) release(CALL_SLOT, keptKey); }, [keptKey, placed, activeCall]);
  const presenting = usePresentedFile(kind === "meeting" ? activeCall : undefined, snapshot?.call.presenting);
  const fileAppearance = useMemo(createFileAppearance, [activeCall]);
  const captions = useCallCaptions(activeCall, setProblem);
  const reactions = useCallReactions(activeCall, setProblem);
  const breakout = useCallBreakout(activeCall);
  const captionsLive = captions.live;
  const reactionsLive = reactions.live;
  const lectureAgent = useRef<string | undefined>(undefined);
  const lastRequest = useRef<string | undefined>(undefined);
  const onLive = useCallback((messages: CallLiveMessage[]) => {
    captionsLive(messages);
    reactionsLive(messages);
    for (const message of messages) {
      if (message.type === "lecture.pick" && message.agent === lectureAgent.current && message.request !== lastRequest.current) {
        lastRequest.current = message.request;
        showLecture(message.title);
      }
      if (message.type === "listening") setLiveListening(message.listening);
      else if (message.type === "agent.state") setLiveAgentStates((prev) => ({ ...prev, [message.participant]: message.state }));
      else if (message.type === "sources.updated") setSourcesTick((count) => count + 1);
    }
  }, [captionsLive, reactionsLive, showLecture]);
  const onAutoRelayFallback = useCallback(() => {
    if (hasTurnRelayServer(joined?.iceServers)) setRelayOnly(true);
  }, [joined?.iceServers]);
  const media = useCallMedia(ended ? undefined : joined, rejoin, refresh, onLive, relayOnly ? "relay" : "all", onAutoRelayFallback);
  const live = media.state?.phase === "live";
  // A listener outside the initial tiles can publish without changing admission.
  const publishers = useMemo(() => new Set(media.state?.producers.map(p => p.participant)), [media.state?.producers]);
  const missingPublisher = stage && live && snapshot && publishers.size > 0 &&
    [...publishers].some(id => !snapshot.participants.some(person => person.id === id));
  useEffect(() => { if (missingPublisher) void refresh(); }, [missingPublisher, refresh]);
  useLiveEvents(["rtc.call.*", "rtc.participant.*", "rtc.endpoint.*", "rtc.invitation.*", "meet.listening.*", "meet.agent.*", "meet.presentation.*", "workspace.request.*"], event => {
    if (event.type.startsWith("rtc.") && event.subject && event.subject !== call) return;
    rosterEvent(event.type, live);
  }, refresh);
  useEffect(() => {
    if (!call || ended) return;
    void refresh();
    const refreshWhenVisible = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(() => { if (!document.hidden) poll(live); }, 3000);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [call, ended, refresh, poll, live]);
  const currentListening = liveListening ?? snapshot?.call.listening ?? [];
  const delegation = hosting.agent?.delegation;
  lectureAgent.current = snapshot?.you.actions.includes("call.admit") && delegation &&
    delegation.appointedBy === account?.principal?.user.id && hosting.agent?.state !== "held" &&
    currentListening.some(entry => entry.participant === hosting.agent?.participant?.id)
    ? hosting.agent?.participant?.id : undefined;
  const listeningKey = JSON.stringify(currentListening);
  const listeningTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (listeningTimer.current !== undefined) window.clearTimeout(listeningTimer.current); }, []);
  // Announce in the call when an agent turns hearing on or off (AGH-111).
  useEffect(() => {
    if (!snapshot) return;
    const prev = previousListening.current;
    previousListening.current = currentListening;
    if (!prev) return;
    const prevBy = new Map(prev.map((entry) => [entry.participant, entry]));
    const nextBy = new Map(currentListening.map((entry) => [entry.participant, entry]));
    const started = currentListening.find(entry => {
      const before = prevBy.get(entry.participant);
      return !before || (!before.notes && entry.notes);
    });
    const change = started ?? prev.find(entry => !nextBy.has(entry.participant));
    if (!change) return;
    playWorkspaceSound(started ? "call-record-start" : "call-record-stop");
    // The localized host identity may arrive after the listening event. Resolve it at render time.
    setListeningChange({ entry: change, stopped: !started });
    if (listeningTimer.current !== undefined) window.clearTimeout(listeningTimer.current);
    listeningTimer.current = window.setTimeout(() => { setListeningChange(undefined); listeningTimer.current = undefined; }, 8000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listeningKey, Boolean(snapshot)]);
  // What this device captures for the call (call/local.ts): opened by this person's own act, and closed with the call.
  const [noise] = useState(() => createNoisePreference());
  const mediaPrefs = useMediaPreferences(noise);
  const onPhone = useRef(phone);
  onPhone.current = phone;
  // The call's rules as the call itself answers them, which every change of the call brings up to date.
  const rules = useRef<CallAction[] | undefined>(undefined);
  rules.current = snapshot?.you.actions;
  const [backgrounds] = useState(createBackgrounds);
  const [local] = useState(() => createLocalMedia({
    processCamera: backgrounds.process,
    capture: (source, choice) => captureSource(source, choice, onPhone.current, noise.state().preferred),
    allowed: (source) => rules.current?.includes(actionOfSource(source)),
  }));
  // Only an explicit join in Chat can start voice. Opening a shared URL never turns on a device.
  const [fromChat] = useState(Boolean(dismiss));
  const voiceStarted = useRef(false);
  useEffect(() => {
    if (fromChat && activeCall && joined?.call.mode === "meeting" && !voiceStarted.current) {
      voiceStarted.current = true;
      local.join({ microphone: true, camera: false });
    }
  }, [fromChat, activeCall, joined, local]);
  const own = useSyncExternalStore<LocalMediaState>(local.subscribe, local.state, local.state);
  const effects = useEffects(backgrounds, own.busy.includes("camera"), local.refreshCamera);
  // The devices to choose from in the call, again whenever one is plugged in or out (RTC-010).
  const devices = useDevices(!!joined && !ended, own.tracks.microphone, own.tracks.camera);
  // Picture-in-picture (MC2, RTC-064 to RTC-067): the call drawn into a floating window by a portal, opened from More
  // options, and by itself on a tab switch or on sharing a window or a screen, as the person chose. Closing it never
  // leaves the call; the call's end closes it.
  const [floating, setFloating] = useState<Floating>();
  const [agentHeader, setAgentHeader] = useState<HTMLDivElement | null>(null);
  const [agentFloat, setAgentFloat] = useState<HTMLDivElement | null>(null);
  const floatingNow = useRef<Floating | undefined>(undefined);
  floatingNow.current = floating;
  const [floatingProblem, setFloatingProblem] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const automatic = useSyncExternalStore(floatingChoice.subscribe, floatingChoice.get, floatingChoice.get);
  // One request at a time: a second one while the first is answered would close the first window the browser opens.
  const floatingAsked = useRef(false);
  const showFloating = useCallback((opened: Floating) => {
    setFloatingProblem(undefined);
    floatingNow.current = opened;
    setFloating(opened);
    void opened.closed.then(() => { if (floatingNow.current === opened) floatingNow.current = undefined; setFloating((current) => current === opened ? undefined : current); });
  }, []);
  useEffect(() => {
    if (!takeFloating) return;
    if (ended || (problem && !snapshot) || joined?.admission.outcome === "wait") {
      takeFloating()?.close();
    } else if (activeCall && snapshot) {
      const opened = takeFloating();
      if (opened) showFloating(opened);
    }
  }, [takeFloating, activeCall, snapshot, ended, problem, joined, showFloating]);
  const openFloat = useCallback(async () => {
    if (floatingNow.current || floatingAsked.current) return;
    floatingAsked.current = true;
    const opened = await openFloating({ width: 360, height: 480 });
    if ("problem" in opened) {
      floatingAsked.current = false;
      // Said for a while, as the call's other notices are, and then gone.
      setFloatingProblem(opened.problem === "unsupported" ? "meet.float.unsupported" : "meet.float.refused");
      window.setTimeout(() => setFloatingProblem(undefined), 8000);
      return;
    }
    floatingAsked.current = false;
    showFloating(opened);
  }, [showFloating]);
  useEffect(() => { if (!activeCall) floatingNow.current?.close(); }, [activeCall]);
  useEffect(() => () => floatingNow.current?.close(), []);
  useEffect(() => (activeCall && opensOnTabSwitch(automatic) ? whenAutomatic(() => void openFloat()) : undefined), [activeCall, automatic, openFloat]);
  // Sharing a window or a screen, not a tab of this browser, opens it as Google Meet does. The browser allows it only
  // shortly after the click that shared; later, the person opens it from More options.
  const sharedSurface = own.screen === "on" ? (own.tracks.screen?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface ?? "unknown" : undefined;
  useEffect(() => {
    if (activeCall && sharedSurface && sharedSurface !== "browser" && opensOnSharing(floatingChoice.get())) void openFloat();
  }, [activeCall, sharedSurface, openFloat]);
  useEffect(() => { local.attach(media.session); }, [local, media.session]);
  useEffect(() => { if (ended) local.stop(); }, [local, ended]);
  // Leaving the page ends capture: the room's own leaving, and the tab's.
  useEffect(() => {
    const stop = () => local.stop();
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); if (!valid.current) stop(); };
  }, [local]);
  // A browser that will not play sound before the person acted on the page says so, and one press turns it on.
  const [silenced, setSilenced] = useState(false);
  const [heard, setHeard] = useState(0);
  const [failedSpeaker, setFailedSpeaker] = useState<string>();
  const missingSpeaker = own.chosen.speaker && devices.loaded && !devices.speakers.some(device => device.deviceId === own.chosen.speaker);

  const refreshAll = useCallback(() => { refreshHosting(); agendaState.refresh(); void refresh(); }, [refreshHosting, agendaState.refresh, refresh]);
  const soundLabel = t(sounds ? "meet.sound.mute" : "meet.sound.unmute");
  const soundButton = <button type="button" aria-label={soundLabel} title={soundLabel}
    onClick={() => setSoundChannelEnabled("meet", !sounds)}>
    {sounds ? <Bell size={20}/> : <BellOff size={20}/>}{!compact && soundLabel}
  </button>;
  const leave = async (everyone = false) => {
    try {
      if (everyone) await callCapability("rtc.call.end", { call });
      else await callCapability("rtc.call.leave", { call, ...(joined?.endpoint ? { endpoint: joined.endpoint } : {}) });
      setEnded(everyone ? "meet.ended.ended" : "meet.ended.left");
    } catch (error) { setProblem(errorText(error)); }
  };
  leaving.current = () => leave();
  // In the dock only the call itself is drawn: what comes before it or after it belongs to the meeting's page.
  if (!placed && (!activeCall || !snapshot)) return null;

  if (compact && (ended || (problem && !joined))) return <div className="me" role="status">
    <h2>{t(ended ?? "meet.ended.failed")}</h2>
    {problem && <p>{problem}</p>}
    <button type="button" className="me-home" onClick={dismiss}>{t("meet.close")}</button>
  </div>;
  if (ended) return <Ended title={t(ended)}/>;
  if (readError && !meeting && !joined) return <Ended title={t("meet.ended.failed")} text={readError}/>;
  if (problem && !joined) return <Ended title={t("meet.ended.failed")} text={problem}/>;
  if (!joined) {
    if (kind === "call" || joining) return <div className="mg-wait" role="status">{t("meet.room.joining")}</div>;
    // Joining with the microphone or the camera turned on is the act that opens them in the call (RTC-010).
    return <GreenRoom backgrounds={backgrounds} meeting={meeting} phone={phone} noise={noise} mediaPrefs={mediaPrefs.prefs} relayOnly={relayOnly} onRelayOnlyChange={setRelayOnly} onUpdatePrefs={(patch) => void mediaPrefs.update(patch)} onMeetingChanged={updateLobby} onRefresh={loadMeeting} onJoin={(on, choice) => { local.join(on, choice); void enter(); }}/>;
  }
  if (joined.admission.outcome === "wait") return <div className="me"><h1>{t("meet.wait.asking")}</h1><p>{t("meet.wait.text")}</p>
    {problem && <p role="alert">{problem}</p>}<button type="button" className="me-home" onClick={() => void leave()}>{t("meet.wait.cancel")}</button></div>;
  if (!snapshot) return <div className="mg-wait" role="status">{problem || t("meet.room.joining")}</div>;

  const may = (action: CallAction) => snapshot.you.actions.includes(action);
  const host = may("call.admit");
  const people = snapshot.participants.filter((person) => person.admission === "admitted");
  const waiting = snapshot.participants.filter((person) => person.admission === "waiting");
  const mayEnd = may("call.end") && (people.length > 1 || waiting.length > 0);
  const self = people.find((person) => person.id === snapshot.you.participant);
  const count = participantCount(people.length, snapshot.stage);
  function panelButton(name: keyof typeof panelIcons) {
    const Icon = panelIcons[name];
    const label = t(`meet.panel.${name}`);
    const hint = name === "sources" || name === "activities" ? t(`meet.hint.${name}`) : label;
    return <button type="button" data-tooltip={hint} aria-label={label} aria-description={name === "people" ? count : undefined} aria-pressed={panel === name}
      onClick={() => setPanel(panel === name ? undefined : name)}>
      <Icon size={name === "info" || name === "people" ? 20 : 24} filled={panel === name}/>
      {name === "people" && <span>{count}</span>}
    </button>;
  }
  // What the call's media is doing, said as it is: nothing is shown as working that does not (RTC-017).
  const state = media.state;
  const assistant = appById("copilot");
  const chat = appById("chat");
  const isCallMember = self && self.role !== "guest" && self.user.id === account?.principal?.user.id;
  const mayOpenChat = Boolean(kind === "meeting" && isCallMember && account.principal?.workspace?.role !== "guest" && chat && !turnedOff(chat, account.servicesOff));
  const mayAsk = isCallMember && supportsPersonalAgent(snapshot.call.origin) && assistant && !turnedOff(assistant, account.servicesOff) && endpointId;
  const agentMic = state?.phase === "live" && own.microphone === "on" && !own.suspended.includes("microphone")
    && !self?.stopped.audio && may("media.publishAudio") && self?.endpoints.some(e => e.id === endpointId && e.state === "connected")
    ? own.tracks.microphone : undefined;
  const notice = joined.media.state === "not_configured" ? "meet.call.mediaUnavailable" : joined.media.state === "unavailable" ? "meet.call.mediaUnreachable"
    : !state || state.phase === "connecting" ? "meet.call.mediaConnecting" : state.phase === "live" ? undefined : `meet.call.media.${state.phase}`;
  const stoppedByHost = state && Object.values(state.stopped).some((reason) => reason === "stopped" || reason === "policy");
  /**
   * Why a control cannot be used now: the call's media is not live, or its rules do not let this person publish that.
   * The rules are the call's own answer, kept up to date. What a host stopped is not among them: turning it on again
   * is this person's to try, and the server's to allow (RTC-012).
   */
  const whyNot = (action: CallAction) => notice ? t(notice) : !may(action) ? t("meet.call.publishNotAllowed") : undefined;
  const control = (source: "microphone" | "camera") => {
    const button = toggleButton(source);
    // On a phone the camera turns instead, and a phone's browser offers no choice of speaker: no settings half there.
    if (phone) return button;
    const audioSetting = source === "microphone" && <>
      <NoiseCancellation preference={noise} track={own.tracks.microphone} replace={local.replaceMicrophone} busy={own.busy.includes("microphone")} menu onPersist={(value) => void mediaPrefs.update({ noiseSuppression: value })}/>
      <AudioEnhancementControl prefs={mediaPrefs.prefs} onChange={(patch) => void mediaPrefs.update(patch)} busy={mediaPrefs.saving} menu/>
    </>;
    const videoSetting = source === "camera" && <>
      <button type="button" role="menuitemcheckbox" aria-checked={effects.mode === "blur"} disabled={effects.busy}
        onClick={() => effects.select(effects.mode === "blur" ? "off" : "blur")}><BlurOn size={20}/>{t("meet.effects.blur")}</button>
      <button type="button" role="menuitem" onClick={() => setPanel("effects")}><BackgroundIcon size={20}/>{t("meet.panel.effects")}</button>
      <VideoEnhancementControls prefs={mediaPrefs.prefs} onChange={(patch) => void mediaPrefs.update(patch)} busy={mediaPrefs.saving} menu/>
    </>;
    return <DeviceGroup audioSetting={audioSetting} videoSetting={videoSetting} source={source} devices={devices} chosen={own.chosen} why={notice ? t(notice) : undefined} onChoose={(kind, id) => void local.choose(kind, id)}>{button}</DeviceGroup>;
  };
  function deviceSetting(kind: "microphone" | "camera" | "speaker", found: MediaDeviceInfo[]) {
    if (kind !== "speaker" && found.some(device => !device.deviceId)) return <AccessButton devices={devices} kind={kind}/>;
    return <label className="mefx-device">
      {t(`meet.green.${kind}`)}
      <SelectControl value={own.chosen[kind] ?? found[0]?.deviceId ?? ""} disabled={!found.length || (kind !== "speaker" && own.busy.includes(kind))}
        onChange={event => void local.choose(kind, event.target.value)}>
        {found.length ? found.map((device, index) => <option key={device.deviceId || index} value={device.deviceId}>
          {device.label || t("meet.devices.unnamed", { number: index + 1 })}
        </option>) : <option value="">{t(kind === "speaker" ? "meet.green.systemSpeaker" : "meet.devices.none")}</option>}
      </SelectControl>
    </label>;
  }
  const toggleButton = (source: "microphone" | "camera") => {
    const on = own[source] === "on";
    const why = whyNot(source === "microphone" ? "media.publishAudio" : "media.publishVideo");
    const label = t(source === "microphone" ? (on ? "meet.control.micOff" : "meet.control.micOn") : (on ? "meet.control.cameraOff" : "meet.control.cameraOn"));
    return <button type="button" className={`mc-button ${on ? "" : "off"}`} aria-label={label} aria-pressed={!on} disabled={!!why || own.busy.includes(source)} title={why ?? label} onClick={() => void local.toggle(source)}>
      {source === "microphone" ? (on ? <Mic size={24}/> : <MicOff size={24} filled/>) : (on ? <Video size={24}/> : <VideoOff size={24} filled/>)}
    </button>;
  };
  const sharing = own.screen === "on";
  const isPresentingFile = Boolean(presenting && presenting.presenter.participant === snapshot.you.participant);
  const mayPresentFile = may("media.publishScreen") && !self?.stopped.screen;
  const whyNoFilePresent = isPresentingFile ? undefined
    : !mayPresentFile ? t("meet.call.publishNotAllowed")
    : presenting && !host ? t("meet.present.alreadyPresenting", { name: presenting.presenter.name })
    : undefined;
  const presentingNow = sharing || isPresentingFile;
  const whyNoScreen = sharing ? undefined : whyNot("media.publishScreen") ?? (canShareScreen() ? undefined : t("meet.call.screenUnsupported"));
  const presentationActions: MenuEntry[] = [
    {
      id: "screen", icon: Monitor,
      label: <>{t(sharing ? "meet.control.stopScreen" : "meet.control.shareScreen")}{whyNoScreen && <small>{whyNoScreen}</small>}</>,
      disabled: !!whyNoScreen || own.busy.includes("screen"),
      onSelect: () => void local.share(),
    },
    {
      id: "file", icon: FileText,
      label: <>{t(isPresentingFile ? "meet.control.stopFile" : "meet.present.button")}{whyNoFilePresent && <small>{whyNoFilePresent}</small>}</>,
      disabled: !!whyNoFilePresent,
      onSelect: () => {
        if (isPresentingFile) void callCapability("meet.present.stop", { call }).then(refresh, (error) => setProblem(errorText(error)));
        else setPresentDialog(true);
      },
    },
  ];
  const cameraOf = (participant: string) => state?.remote.find((entry) => entry.producer.participant === participant && entry.producer.source === "camera");
  const speaks = (participant: string) => !!state?.producers.some((entry) => entry.participant === participant && entry.source === "microphone" && !entry.paused);
  const known = !!state && state.phase !== "connecting" && state.phase !== "ended";
  const nameOf = (participant: string) => people.find((person) => person.id === participant)?.user.name ?? "";
  // Shared screens take the stage, one's own first, and the people stand beside them (docs/ui/meet.md, Presenting).
  const screens: { key: string; name: string; track?: MediaStreamTrack; problem?: string }[] = [
    ...(own.tracks.screen ? [{ key: "own", name: self?.user.name ?? "", track: own.tracks.screen }] : []),
    ...(state?.remote ?? []).filter((entry) => entry.producer.source === "screen").map((entry) => ({ key: entry.producer.id, name: nameOf(entry.producer.participant), track: entry.track, problem: entry.problem })),
  ];
  // A caller waiting for an answer sees who is ringing, before there is a remote participant.
  const ringing = snapshot.call.mode === "direct" && people.length === 1 && !screens.length
    ? snapshot.invitations.find(entry => entry.state === "offered" && entry.invitedBy === self?.user.id)?.invitee
    : undefined;
  // What the floating window shows: what is presented first, then the people, the one speaking marked, four at most.
  const floatingTiles = (): FloatingTile[] => [
    ...screens.filter((screen) => screen.track).slice(0, 1).map((screen) => ({ key: `screen:${screen.key}`, name: screen.name, track: screen.track, presenting: true })),
    ...people.map((person) => {
      const mine = person.id === snapshot.you.participant;
      const track = mine ? own.tracks.camera : cameraOf(person.id)?.track;
      const user = person.kind === "agent" ? undefined : person.user;
      return { key: person.id, name: person.user.name, user, ...(track ? { track } : {}), ...(mine ? { mirror: true } : {}), speaking: speaks(person.id) };
    }),
  ].slice(0, 4);
  const agentState = (participant: string): AgentState | undefined =>
    liveAgentStates[participant]
    ?? (hosting.agent?.participant?.id === participant ? hosting.agent.state : undefined)
    ?? hosting.agent?.agents?.find((entry) => entry.participant.id === participant)?.state;
  const visibleCameras = state?.remote.filter(entry => entry.producer.source === "camera" && entry.track && !entry.producer.paused)
    .map(entry => entry.producer.participant) ?? [];
  const tiles = stageTiles(people, snapshot.you.participant, visibleCameras).map((person) => {
    // An agent publishes no video: its face is drawn here from its definition (AGH-101).
    if (person.kind === "agent") return <AgentTile key={person.id} person={person} state={agentState(person.id)} phone={phone}/>;
    const mine = person.id === snapshot.you.participant;
    // A device that lost its connection keeps its place for a while, and is shown as reconnecting, not as gone (RTC-034).
    const away = person.endpoints.length > 0 && person.endpoints.every((endpoint) => endpoint.state === "reconnecting");
    const camera = mine ? undefined : cameraOf(person.id);
    // A camera that is paused sends nothing: the person's picture stands for it, not its last frame.
    const shown = mine ? (own.suspended.includes("camera") ? undefined : own.tracks.camera) : camera?.producer.paused ? undefined : camera?.track;
    const picture = <Avatar id={person.user.id} name={person.user.name} picture={person.user.picture} size={phone ? 64 : 96}/>;
    const selfFilter = mine ? videoFilterOf(mediaPrefs.prefs.appearanceTouchUp, mediaPrefs.prefs.lightingAdjustment) : undefined;
    return <div key={person.id} className="mc-tile" data-self={mine || undefined} data-participant={person.user.name} data-testid="tile" data-lighting={mine && mediaPrefs.prefs.lightingAdjustment ? "on" : undefined} data-appearance={mine && mediaPrefs.prefs.appearanceTouchUp !== "off" ? mediaPrefs.prefs.appearanceTouchUp : undefined}>
      {shown ? <Track kind="video" track={shown} mirror={mine && own.facing !== "environment"} filter={selfFilter} fallback={mine ? undefined : picture}/> : picture}
      {camera?.problem === "unsupported_codec" && <span className="mc-badge" role="status">{t("meet.call.trackUnsupported")}</span>}
      {known && !speaks(person.id) && <span className="mc-muted" role="img" aria-label={t("meet.call.micOff")}><MicOff size={16} filled/></span>}
      {away && <span className="mc-reconnecting" role="status">{t("meet.call.personReconnecting")}</span>}
      <span className="mc-name">{person.user.name}{mine ? ` · ${t("meet.call.you")}` : ""}</span>
      {person.hand && <span className="mc-hand" aria-label={t("meet.call.handRaised")}><Hand size={20} filled/></span>}
    </div>;
  });
  const PanelIcon = panel && panelIcons[panel];
  const moderation = panel === "host" && host && <Host snapshot={snapshot} meeting={meeting} reactionsEnabled={reactions.enabled} onReactionsToggle={(next) => void reactions.setEnabled(next)} onMeetingChanged={loadMeeting}/>;
  const agentSlot = mayAsk && placed && <div ref={setAgentHeader} className="mc-agent-slot"/>;
  const micHint = !ringing && snapshot.call.mode === "direct" && people.length > 1 && state?.phase === "live"
    && own.microphone === "off" && !whyNot("media.publishAudio") && !own.busy.includes("microphone") &&
    <button type="button" className="mc-call-muted" onClick={() => void local.toggle("microphone")}>{t("meet.call.unmuteHint")}</button>;
  return <>
    {mayAsk && (placed || floating) && <MeetingAgent key={endpointId} call={snapshot.call.id} endpoint={endpointId!} track={agentMic}
      anchor={agentFloat ?? agentHeader} onLectureFile={host && kind === "meeting" ? title => {
        floatingNow.current?.close();
        window.focus();
        showLecture(title);
      } : undefined}/>}
    {placed && !compact && <PageSurface mode="immersive" app={appById("meet")} chrome={{ bar: false }}>{null}</PageSurface>}
    <div className={placed && !(compact && floating) ? "mc" : "mc mc-away"}>
    {compact ? <header className="mc-window-head">
      <span>{snapshot.call.title || t("meet.call.title")}</span>
      {agentSlot}
      {soundButton}
      <button type="button" aria-label={t("meet.float.open")} title={t(canFloat() ? "meet.float.open" : "meet.float.unsupported")}
        disabled={!canFloat() || !!floating} onClick={() => void openFloat()}><PictureInPicture size={20}/></button>
      <button type="button" aria-label={t("meet.window.minimize")} title={t("meet.window.minimize")} onClick={dismiss}><Minus size={20}/></button>
      <a href={`#/meet/call/${encodeURIComponent(id)}`} aria-label={t("meet.window.expand")} title={t("meet.window.expand")}><Maximize size={20}/></a>
    </header> : <div className="mc-top">
      <span>{meeting?.title || meeting?.code || t("meet.call.title")}</span>
      {panelButton("info")}
      {panelButton("people")}
      {agentSlot}
    </div>}
    <div className="mc-stage-pills">
      {!floating && micHint}
      <RecordingPill status={recording.status}/>
      {own.camera === "on" && panel !== "effects" && <BackgroundStatus effects={effects}/>}
      <AgendaPill view={agendaState.view} timekeeping={agendaState.timekeeping} onOpen={() => setPanel("agenda")}/>
      <ListeningPill listening={currentListening} participants={snapshot.participants}/>
      <AgentPill agent={hosting.agent}/>
      {decisionIdentity.hasActiveCollectorIdentity && decisionIdentity.focusedGoal && (
        <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
          <button
            type="button"
            className="mc-pill"
            data-testid="meet-mark-key-moment-btn"
            onClick={() => { setBookmarkOpen((prev) => !prev); setBookmarkSaved(false); }}
          >
            {bookmarkSaved ? t("meet.decision.momentSaved") : t("meet.decision.markMoment")}
          </button>
          {bookmarkOpen && (
            <form
              data-testid="meet-mark-key-moment-form"
              style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
              onSubmit={(event) => {
                event.preventDefault();
                const goal = decisionIdentity.focusedGoal;
                const text = bookmarkNote.trim();
                if (!goal || !text || bookmarkBusy) return;
                setBookmarkBusy(true);
                const startedAt = snapshot.call.startedAt ?? Date.now();
                const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                void callCapability("decisions.goal.bind", {
                  goalId: goal.id,
                  resource: { type: ["meet", "meeting"].join("."), id: meeting?.id ?? id },
                  bindingRole: "meeting",
                  title: meeting?.title || snapshot.call.title || t("meet.decision.meetingFallback"),
                }).catch(() => undefined).then(() =>
                  goal.primaryDecisionId
                    ? callCapability("decisions.evidence.add", {
                        decisionId: goal.primaryDecisionId,
                        kind: "fact",
                        assertion: "stated",
                        summary: `[${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, "0")}] ${text}`,
                        anchor: {
                          resource: {
                            workspace: account?.principal?.workspace?.id ?? "default",
                            type: ["meet", "meeting"].join("."),
                            id: meeting?.id ?? id,
                          },
                          anchor: {
                            kind: "source",
                            href: meeting?.code
                              ? `#/meet/m/${encodeURIComponent(meeting.code)}`
                              : `#/meet/call/${encodeURIComponent(snapshot.call.id)}`,
                          },
                        },
                      })
                    : undefined,
                ).then(() => {
                  setBookmarkNote("");
                  setBookmarkOpen(false);
                  setBookmarkSaved(true);
                }, (err) => {
                  setProblem(errorText(err));
                }).finally(() => setBookmarkBusy(false));
              }}
            >
              <input
                type="text"
                value={bookmarkNote}
                placeholder={t("meet.decision.momentPlaceholder")}
                aria-label={t("meet.decision.momentPlaceholder")}
                data-testid="meet-mark-key-moment-input"
                onChange={(e) => setBookmarkNote(e.target.value)}
                style={{ padding: "4px 8px", borderRadius: "var(--ow-radius-8)", border: "1px solid var(--ow-color-outline-variant)" }}
              />
              <button type="submit" className="mc-pill" disabled={bookmarkBusy || !bookmarkNote.trim()} data-testid="meet-mark-key-moment-save">
                {t("meet.decision.saveMoment")}
              </button>
            </form>
          )}
        </span>
      )}
    </div>
    <PendingHostConfirmations agent={hosting.agent} refresh={refreshAll}/>
    <AgentHostActBanner activity={hosting.agent?.activity} me={account?.principal?.user.id}/>
    {listeningChange && <p className="mc-banner mc-listening-change" role="status">
      {t(listeningChange.stopped ? "meet.hosting.listeningStopped"
        : listeningChange.entry.notes ? "meet.hosting.listeningStartedNotes" : "meet.hosting.listeningStarted", {
        name: nameOf(listeningChange.entry.participant) || listeningChange.entry.name || t("meet.hosting.mark"),
      })}
    </p>}
    {notice && <div className="mc-banner mc-media-notice" role="status">{t(notice)}</div>}
    {stoppedByHost && <p className="mc-banner" role="status">{t("meet.call.stoppedByHost")}</p>}
    {own.suspended.map((source) => <p key={source} className="mc-banner" role="status">{t(source === "camera" ? "meet.camera.paused" : "meet.microphone.paused")}</p>)}
    {own.problem && <p className="mc-banner mc-banner-warn" role="alert">{own.problem.id ? t(own.problem.id) : own.problem.text}</p>}
    {problem && <p className="mc-banner mc-banner-warn" role="alert">{problem}</p>}
    {(missingSpeaker || (failedSpeaker && failedSpeaker === own.chosen.speaker)) && <div className="mc-banner mc-banner-warn" role="alert">
      {t("meet.devices.outputFailed")}
      <button type="button" className="mc-sound" onClick={() => { setFailedSpeaker(undefined); void local.choose("speaker", ""); }}>
        {t("meet.green.systemSpeaker")}
      </button>
    </div>}
    {silenced && <div className="mc-banner" role="status">{t("meet.call.soundBlocked")}
      <button type="button" className="mc-sound" onClick={() => { setSilenced(false); setHeard((count) => count + 1); }}>{t("meet.call.soundOn")}</button></div>}
    {sharing && <div className="mc-sharing" role="status">{t("meet.call.presenting")}
      <button type="button" onClick={() => void local.share()}>{t("meet.control.stopPresenting")}</button></div>}
    <BreakoutBanner call={snapshot.call.id} breakout={breakout.breakout} host={host} onOpenActivities={() => setPanel("activities")} onChanged={breakout.refresh}/>
    {state?.remote.filter((entry) => entry.producer.kind === "audio" && entry.track).map((entry) => <Track key={entry.producer.id} kind="audio" track={entry.track!} attempt={heard} sink={own.chosen.speaker} volume={captions.interpretation ? LIVE_TRANSLATION_BOUNDS.duckedRemoteVolume : 1} onBlocked={() => setSilenced(true)} onOutputError={setFailedSpeaker}/>)}
    <div className="mc-body">{presenting || screens.length ? <div className="mc-presenting">
      {presenting && <PresentationStage
        key={`${presenting.file.id}:${isPresentingFile ? "presenter" : "follower"}:${presenting.viewOnly ? "ro" : "rw"}`}
        call={snapshot.call.id}
        presenting={presenting}
        appearance={fileAppearance}
        isPresenter={isPresentingFile}
        host={host}
        phone={phone}
        hostingAgent={hosting.agent?.delegation ? {
          appointed: true,
          held: hosting.agent.state === "held",
          state: hostParticipant ? agentState(hostParticipant.id) : hosting.agent.state,
          isAppointer: hosting.agent.delegation.appointedBy === account?.principal?.user.id,
        } : undefined}
        onChanged={() => void refresh()}
        onError={setProblem}
      />}
      {screens.map((screen) => <div key={screen.key} className="mc-tile mc-screen" data-participant={screen.name} data-testid="screen">
        {screen.track && <Track kind="video" track={screen.track}/>}
        {screen.problem === "unsupported_codec" && <span className="mc-badge" role="status">{t("meet.call.trackUnsupported")}</span>}
        <span className="mc-name">{t("meet.call.screenOf", { name: screen.name })}</span>
      </div>)}
      <div className="mc-strip">{tiles}</div>
    </div> : <div className="mc-grid" data-count={tiles.length}
      style={{ "--mc-columns": Math.max(1, Math.ceil(Math.sqrt(tiles.length))) } as CSSProperties}>{tiles}</div>}
    {panel === "effects" && <BackgroundPanel effects={effects} prefs={mediaPrefs.prefs} onChange={patch => void mediaPrefs.update(patch)}
      track={own.suspended.includes("camera") ? undefined : own.tracks.camera} mirror={own.facing !== "environment"} onClose={() => setPanel(undefined)}/>}
    {panel && panel !== "effects" && <aside className="mc-panel" aria-label={t(`meet.panel.${panel}`)}><header>
      <h2>{PanelIcon && <PanelIcon size={22}/>} {t(`meet.panel.${panel}`)}</h2>
      <button type="button" onClick={() => setPanel(undefined)} aria-label={t("meet.close")}><X size={24}/></button></header>
      <div key={panel} className="mc-panel-body">
        {panel === "assistant" && kind === "meeting" && <AssistantPanel call={snapshot.call.id} agent={hosting.agent}/>}
        {panel === "agenda" && kind === "meeting" && (
          <AgendaPanel
            call={snapshot.call.id}
            view={agendaState.view}
            timekeeping={agendaState.timekeeping}
            host={host}
            isAppointer={Boolean(hosting.agent?.delegation && hosting.agent.delegation.appointedBy === account?.principal?.user.id)}
            hostingActive={Boolean(hosting.agent?.delegation && hosting.agent.state !== "held")}
            refresh={refreshAll}
          />
        )}
        {panel === "people" && <People microphoneOn={known ? speaks : undefined} snapshot={snapshot} meeting={meeting} host={host} may={may} agentState={agentState} hosting={hosting.agent} onFloorChanged={refreshAll} onMeetingChanged={loadMeeting}/>}
        {panel === "chat" && <Chat call={snapshot.call.id} workspaceChat={mayOpenChat}/>}
        {panel === "sources" && <SourcesPanel call={snapshot.call.id} agent={hosting.agent} tick={sourcesTick}/>}
        {panel === "activities" && <ActivitiesPanel call={snapshot.call.id} host={host} snapshot={snapshot} breakout={breakout.breakout} onBreakoutChanged={breakout.refresh}/>}
        {panel === "info" && <Details meeting={meeting} call={snapshot.call}/>}
        {!delegation && moderation}
        {panel === "host" && host && kind === "meeting" && <HostingAgentControls call={snapshot.call.id} meeting={meeting?.id} agent={hosting.agent} listening={currentListening} me={account?.principal?.user.id} refresh={refreshAll}/>}
        {delegation && moderation}
        {panel === "host" && host && kind === "meeting" && meeting && <AfterMeetingControls meeting={meeting} call={snapshot.call.id} delegationRevision={hosting.agent?.delegation?.revision} onMeetingChanged={setMeeting}/>}
        {panel === "recording" && recording.status && <RecordingPanel status={recording.status} refresh={recording.refresh} organizer={meeting?.you === "host"} requested={notesRequested} onRequest={setNotesRequested} defaultQuality={mediaPrefs.prefs.recordingQuality} onQualityChange={mediaPrefs.setRecordingQuality}/>}
      </div>
    </aside>}</div>
    {host && waiting.length > 0 && panel !== "people" && <div className="mc-knock" role="status">{t("meet.call.waiting", { count: waiting.length, name: waiting[0].user.name })}
      <button type="button" onClick={() => setPanel("people")}>{t("meet.call.view")}</button></div>}
    <ReactionsOverlay reactions={reactions.recent}/>
    {(captions.on || captions.interpretation) && <CaptionBand
      captions={captions.on ? captions.captions : []}
      names={new Map(snapshot.participants.map((person) => [person.id, person.user.name]))}
      participants={new Map(snapshot.participants.map((person) => [person.id, person]))}
      targetLanguage={captions.language}
      interpretation={captions.interpretation}
      interpretationCount={captions.interpretationCount}
      interpretationPlaying={captions.interpretationPlaying}
      onOpenTranslation={() => setTranslationOpen(true)}
    />}
    {compact ? <footer className="mc-controls">
      {toggleButton("microphone")}
      {toggleButton("camera")}
      <HangUp mayEnd={mayEnd} leave={leave}/>
    </footer> : <footer className="mc-bar">
      <div className="mc-bar-start">
        {panelButton("effects")}
        {kind === "meeting" && panelButton("assistant")}
        {kind === "meeting" && panelButton("agenda")}
        {panelButton("sources")}
      </div>
      <div className="mc-controls">
        {control("microphone")}
        {control("camera")}
        {phone && own.camera === "on" && <button type="button" className="mc-round" aria-label={t("meet.control.switchCamera")} title={t("meet.control.switchCamera")}
          disabled={own.busy.includes("camera")} onClick={() => void local.flip()}><SwitchCamera size={24}/></button>}
        <Menu trigger={<ScreenShare size={24} filled={presentingNow}/>} triggerLabel={t(presentingNow ? "meet.control.presentationOptions" : "meet.control.present")}
          triggerClassName={presentingNow ? "mc-button on" : "mc-button"} side="top" align="center" sideOffset={8}
          className="mc-present-menu" entries={presentationActions}/>
        <ReactionsButton reactions={reactions}/>
        <CaptionTranslationControl captions={captions} open={translationOpen} onOpenChange={setTranslationOpen}/>
        <button type="button" className="mc-button" aria-label={self?.hand ? t("meet.control.lowerHand") : t("meet.control.raiseHand")} aria-pressed={!!self?.hand}
          onClick={() => { void callCapability("rtc.participant.hand", { call, raised: !self?.hand }).then(refresh, (error) => setProblem(errorText(error))); }}><Hand size={24} filled={Boolean(self?.hand)}/></button>
        <Popover className="mc-more" label={t("meet.float.more")} icon={<EllipsisVertical size={24}/>} align="center">
          <button type="button" disabled={!canFloat() || Boolean(floating)} title={canFloat() ? undefined : t("meet.float.unsupported")} onClick={() => void openFloat()}>
            <PictureInPicture size={20}/>{t("meet.float.open")}
          </button>
          {soundButton}
          <button type="button" onClick={() => setSettingsOpen(true)}><Settings size={20}/>{t("meet.settings.title")}</button>
        </Popover>
        <HangUp key={String(mayEnd)} mayEnd={mayEnd} leave={leave}/>
      </div>
      <nav className="mc-bar-end">
        {panelButton("chat")}
        {panelButton("activities")}
        {host && panelButton("host")}
        {recording.status && panelButton("recording")}
      </nav>
    </footer>}
    {settingsOpen && <MeetSettings onClose={() => setSettingsOpen(false)}
      audio={<>
        {deviceSetting("microphone", devices.microphones)}
        <NoiseCancellation preference={noise} track={own.tracks.microphone} replace={local.replaceMicrophone} busy={own.busy.includes("microphone")} onPersist={value => void mediaPrefs.update({ noiseSuppression: value })}/>
        <AudioEnhancementControl prefs={mediaPrefs.prefs} onChange={patch => void mediaPrefs.update(patch)} busy={mediaPrefs.saving}/>
        {canChooseSpeaker() && deviceSetting("speaker", devices.speakers)}
        <SpeakerTest sink={own.chosen.speaker}/>
      </>}
      video={<>
        <button type="button" className="mefx-link" onClick={() => { setSettingsOpen(false); setPanel("effects"); }}>
          <BackgroundIcon size={20}/>{t("meet.panel.effects")}
        </button>
        <div className="mefx-camera">
          {deviceSetting("camera", devices.cameras)}
          <div className="mefx-view"><BackgroundPreview track={own.suspended.includes("camera") ? undefined : own.tracks.camera}
            mirror={own.facing !== "environment"} filter={videoFilterOf(mediaPrefs.prefs.appearanceTouchUp, mediaPrefs.prefs.lightingAdjustment)}/></div>
        </div>
      </>}/>}
    {presentDialog && <PresentFileDialog initialTitle={typeof presentDialog === "string" ? presentDialog : undefined} call={snapshot.call.id} presenting={presenting} host={host}
      agent={hosting.agent} me={account?.principal?.user.id}
      listening={currentListening.some(entry => entry.participant === hosting.agent?.participant?.id)}
      onStarted={refreshAll} onError={setProblem} onClose={() => setPresentDialog(false)}/>}
  </div>
  {floatingProblem && placed && <p className="mc-float-problem" role="status">{t(floatingProblem)}</p>}
  {floating && createPortal(<FloatingCall
    agent={mayAsk && <div ref={setAgentFloat} className="mc-agent-slot"/>} micHint={micHint}
    title={ringing ? t("meet.people.ringing") : meeting?.title || meeting?.code || snapshot.call.title || t("meet.call.title")}
    tiles={ringing ? [{ key: ringing.id, name: ringing.name, user: ringing }] : floatingTiles()}
    caption={(() => {
      if (!captions.on) return undefined;
      const last = captions.captions.at(-1);
      return last ? { name: nameOf(last.participant) || t("meet.hosting.mark"), text: last.text } : undefined;
    })()}
    onBack={() => { floating.close(); window.focus(); }}
    controls={{
      microphone: { on: own.microphone === "on", why: whyNot("media.publishAudio"), busy: own.busy.includes("microphone") },
      camera: { on: own.camera === "on", why: whyNot("media.publishVideo"), busy: own.busy.includes("camera") },
      hand: Boolean(self?.hand),
      captions: { on: captions.on, why: captions.on ? undefined : captions.why, busy: captions.busy },
      onToggle: (source) => void local.toggle(source),
      onHand: () => { void callCapability("rtc.participant.hand", { call, raised: !self?.hand }).then(refresh, (error) => setProblem(errorText(error))); },
      onCaptions: () => void captions.toggle(),
      onLeave: () => void leave(),
    }}
  />, floating.document.body)}
  {!placed && !(dismiss && floating) && <MiniCall
    title={meeting?.title || meeting?.code || t("meet.call.title")}
    microphone={{ on: own.microphone === "on", why: whyNot("media.publishAudio"), busy: own.busy.includes("microphone") }}
    camera={{ on: own.camera === "on", why: whyNot("media.publishVideo"), busy: own.busy.includes("camera") }}
    hand={Boolean(self?.hand)}
    back={kind === "meeting" ? `#/meet/${id}` : `#/meet/call/${id}`}
    onToggle={(source) => void local.toggle(source)}
    onHand={() => { void callCapability("rtc.participant.hand", { call, raised: !self?.hand }).then(refresh, (error) => setProblem(errorText(error))); }}
    onLeave={() => void leave()}
  />}</>;
}
/**
 * The device's media in the call it joined (call/session.ts): opened with the join's grant where the call has media,
 * and left when the page leaves the call or joins anew. Without a media service there is no session, and the page says so.
 */
function useCallMedia(joined: JoinAnswer | undefined, rejoin: () => Promise<{ grant: string; mediaEpoch: number } | undefined>, onCallChanged: () => void,
  onLive: (messages: CallLiveMessage[]) => void, iceTransportPolicy: RTCIceTransportPolicy, onIceFallback: () => void) {
  const [session, setSession] = useState<CallMedia>();
  const latest = useRef({ rejoin, onCallChanged, onLive, onIceFallback });
  latest.current = { rejoin, onCallChanged, onLive, onIceFallback };
  const call = joined?.call.id, endpoint = joined?.endpoint, grant = joined?.media.state === "ready" ? joined.grant : undefined, mediaEpoch = joined?.call.mediaEpoch;
  const meeting = joined?.call.mode === "meeting";
  const iceServers = useRef(joined?.iceServers);
  iceServers.current = joined?.iceServers;
  const initialPolicy = useRef(iceTransportPolicy);
  initialPolicy.current = iceTransportPolicy;
  useEffect(() => {
    if (!call || !endpoint || !grant || mediaEpoch === undefined) return;
    let active = true;
    let started: CallMedia | undefined;
    // The media engine is fetched here, when a call with media starts, and not with the page (call/device.ts).
    void loadMediaDevice({ meeting, iceServers: iceServers.current, iceTransportPolicy: initialPolicy.current }).then((device) => {
      if (!active) return;
      started = startCallMedia({ callId: call, endpointId: endpoint, mediaEpoch, grant, device, rejoin: () => latest.current.rejoin(), onCallChanged: () => latest.current.onCallChanged(),
        onLive: (messages) => latest.current.onLive(messages), onIceFallback: () => latest.current.onIceFallback() });
      setSession(started);
    });
    // A tab that is closed tells the call so, so that the others do not look at a picture that stopped.
    const gone = () => { void started?.leave(); };
    window.addEventListener("pagehide", gone);
    return () => { active = false; window.removeEventListener("pagehide", gone); setSession(undefined); void started?.leave(); };
    // A grant opens one session; auto relay fallback updates the device policy in place and rejoins for a fresh grant.
  }, [call, endpoint, grant, mediaEpoch, meeting]);
  const subscribe = useCallback((changed: () => void) => session?.subscribe(changed) ?? (() => {}), [session]);
  const state = useSyncExternalStore<CallMediaState | undefined>(subscribe, () => session?.state(), () => undefined);
  return { session, state };
}

/** A track on the page: a video in its tile, or audio that is only heard. */
function Track({ track, kind, mirror, attempt, sink, volume, filter, fallback, onBlocked, onOutputError }: { fallback?: ReactNode; track: MediaStreamTrack; kind: "audio" | "video"; mirror?: boolean; attempt?: number; sink?: string; volume?: number; filter?: string; onBlocked?(): void; onOutputError?(id: string | undefined): void }) {
  const element = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [interrupted, setInterrupted] = useState<MediaStreamTrack>();
  const remoteCamera = !!fallback;
  useEffect(() => {
    const video = element.current;
    if (!video || !remoteCamera) return;
    // Keep the same subscribed track attached. A late frame can resume playback without reopening capture.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = () => {
      timer ??= setTimeout(() => setInterrupted(track), 2000);
    };
    const ready = () => {
      if (track.muted) return;
      clearTimeout(timer);
      timer = undefined;
      setInterrupted(undefined);
    };
    if (track.muted) waiting();
    track.addEventListener("mute", waiting);
    track.addEventListener("unmute", ready);
    video.addEventListener("waiting", waiting);
    video.addEventListener("playing", ready);
    return () => {
      clearTimeout(timer);
      track.removeEventListener("mute", waiting);
      track.removeEventListener("unmute", ready);
      video.removeEventListener("waiting", waiting);
      video.removeEventListener("playing", ready);
    };
  }, [track, remoteCamera]);
  const blocked = useRef(onBlocked);
  blocked.current = onBlocked;
  useEffect(() => {
    const current = element.current;
    if (!current) return;
    current.srcObject = new MediaStream([track]);
    return () => { current.srcObject = null; };
  }, [track]);
  // Duck remote speaker volume while private spoken interpretation plays (AGH-196).
  useEffect(() => {
    if (kind === "audio" && element.current && volume !== undefined) {
      element.current.volume = Math.max(0, Math.min(1, volume));
    }
  }, [kind, volume]);
  // Do not autoplay on the system speakers while a chosen output is still being connected.
  useEffect(() => {
    const current = element.current;
    if (kind !== "audio" || !current) return;
    let active = true;
    current.pause();
    void routeSpeaker(current, sink).then(() => {
      if (!active) return;
      onOutputError?.(undefined);
      void current.play().catch(() => { if (active) blocked.current?.(); });
    }, () => {
      if (!active) return;
      if (sink) onOutputError?.(sink);
      else blocked.current?.();
    });
    return () => { active = false; };
  }, [kind, track, attempt, sink, onOutputError]);
  if (kind === "audio") return <audio ref={element}/>;
  const hidden = remoteCamera && interrupted === track;
  return <>
    <video ref={element} autoPlay playsInline muted hidden={hidden} className={mirror ? "mirror" : undefined} style={filter ? { filter } : undefined}/>
    {hidden && fallback}
  </>;
}

/** The browser's microphones, cameras and speakers while `active`, listed again when one is plugged in or out. */
function useDevices(active: boolean, microphone?: MediaStreamTrack, camera?: MediaStreamTrack) {
  const [permissions, setPermissions] = useState(0);
  const [requesting, setRequesting] = useState(false);
  const [accessProblem, setAccessProblem] = useState<DeviceProblem>();

  // Asking for the device list is not consent to unmute or publish video when joining.
  async function allowDevice(kind: "audio" | "video") {
    setRequesting(true);
    setAccessProblem(undefined);
    const result = await capture({ [kind]: true });
    result.stream?.getTracks().forEach(track => track.stop());
    setAccessProblem(result.problem);
    setPermissions(count => count + 1);
    setRequesting(false);
  }

  const [devices, setDevices] = useState<Devices>();
  useEffect(() => {
    if (!active) return;
    // Permission can reveal more inputs and speakers without a devicechange event.
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void listDevices().then(next => { if (request === revision) setDevices(next); });
    };
    refresh();
    const stop = watchDevices(refresh);
    return () => { revision++; stop(); };
  }, [active, microphone, camera, permissions]);
  return {
    loaded: !!devices, microphones: devices?.microphones ?? [], cameras: devices?.cameras ?? [],
    speakers: devices?.speakers.filter(device => device.deviceId) ?? [],
    requesting, accessProblem, setAccessProblem, allowDevice,
  };
}

function AccessButton({ devices, kind, menu }: { devices: ReturnType<typeof useDevices>; kind: "microphone" | "camera"; menu?: boolean }) {
  const t = useT();
  return <>
    <button type="button" className="mefx-link" role={menu ? "menuitem" : undefined} disabled={devices.requesting}
      onClick={() => void devices.allowDevice(kind === "microphone" ? "audio" : "video")}>
      {t(kind === "microphone" ? "meet.devices.allowAudio" : "meet.devices.allowVideo")}
    </button>
    {devices.accessProblem && <p role="alert">{t(`meet.device.${devices.accessProblem}`)}</p>}
  </>;
}

/** Whether this browser lets a page choose the speaker it plays through. */
const canChooseSpeaker = () => typeof HTMLMediaElement !== "undefined" && typeof HTMLMediaElement.prototype.setSinkId === "function";

/**
 * The microphone or the camera with its settings half: a menu of the devices to switch to in the call, and, beside the
 * microphone, the speakers (docs/ui/meet.md, Control bar). Choosing one is the person's own act (RTC-010).
 */
function DeviceGroup({ source, devices, chosen, why, onChoose, children, audioSetting, videoSetting }: {
  source: "microphone" | "camera"; devices: ReturnType<typeof useDevices>; chosen: LocalMediaState["chosen"];
  /** Why the devices cannot be chosen now: the call carries no media. */
  why?: string; audioSetting?: ReactNode; videoSetting?: ReactNode;
  onChoose(kind: "microphone" | "camera" | "speaker", id: string): void; children: ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !group.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  const label = t(source === "microphone" ? "meet.control.audioSettings" : "meet.control.videoSettings");
  const list = (kind: "microphone" | "camera" | "speaker", found: MediaDeviceInfo[]) => {
    if (kind !== "speaker" && found.some(device => !device.deviceId)) return <AccessButton devices={devices} kind={kind} menu/>;
    const current = chosen[kind] ?? found[0]?.deviceId;
    return <div role="group" aria-label={t(`meet.devices.${kind}`)}>
      <h3>{t(`meet.devices.${kind}`)}</h3>
      {found.length ? found.map((device, index) => <button key={device.deviceId || index} type="button" role="menuitemradio" aria-checked={device.deviceId === current}
        onClick={() => { setOpen(false); onChoose(kind, device.deviceId); }}>
        <span>{device.label || t("meet.devices.unnamed", { number: index + 1 })}</span>{device.deviceId === current && <Check size={18}/>}
      </button>) : <p>{t(kind === "speaker" ? "meet.green.systemSpeaker" : "meet.devices.none")}</p>}
    </div>;
  };
  return <div className="mc-group" ref={group}>
    <button type="button" className="mc-settings" aria-label={label} title={why ?? label} aria-haspopup="menu" aria-expanded={open} disabled={!!why} onClick={() => setOpen(!open)}><ChevronUp size={20}/></button>
    {children}
    {open && <div className="mc-menu" role="menu" aria-label={label}>
      {source === "microphone" ? list("microphone", devices.microphones) : list("camera", devices.cameras)}
      {source === "microphone" && canChooseSpeaker() && list("speaker", devices.speakers)}
      {audioSetting}
      {videoSetting && <div onClick={event => { if ((event.target as Element).closest("button")) setOpen(false); }}>{videoSetting}</div>}
    </div>}
  </div>;
}

function usePreviewDevice(constraints?: MediaStreamConstraints) {
  const [device, setDevice] = useState<{ stream?: MediaStream; problem?: DeviceProblem }>({});
  const inUse = useRef<MediaStream | undefined>(undefined);
  useEffect(() => {
    let active = true;
    let stream: MediaStream | undefined;
    setDevice({});
    if (constraints) void capture(constraints).then(result => {
      if (!active) {
        result.stream?.getTracks().forEach(track => track.stop());
        return;
      }
      inUse.current = stream = result.stream;
      setDevice(result);
    });
    return () => {
      active = false;
      inUse.current = undefined;
      stream?.getTracks().forEach(track => track.stop());
    };
  }, [constraints]);
  async function replaceMicrophone(before: MediaStreamTrack, open: OpenMicrophone) {
    const { stream } = device;
    const current = () => !!stream && inUse.current === stream && stream.getAudioTracks().includes(before);
    if (!stream || !current() || before.readyState === "ended") return;
    before.stop();
    const next = await open(current);
    if (!current()) { next?.stop(); return; }
    stream.removeTrack(before);
    if (!next) { setDevice({ problem: "failed" }); return; }
    stream.addTrack(next);
    setDevice({ stream });
    return next;
  }
  return { ...device, replaceMicrophone };
}

/** Capture can be suspended while a phone is in the background, or end when the device is lost. */
function useTrackState(track?: MediaStreamTrack) {
  const subscribe = useCallback((changed: () => void) => {
    if (!track) return () => {};
    for (const event of ["mute", "unmute", "ended"]) track.addEventListener(event, changed);
    document.addEventListener("visibilitychange", changed);
    return () => {
      for (const event of ["mute", "unmute", "ended"]) track.removeEventListener(event, changed);
      document.removeEventListener("visibilitychange", changed);
    };
  }, [track]);
  return useSyncExternalStore(subscribe, () => {
    if (!track) return "off";
    if (track.readyState === "ended") return "ended";
    return track.muted ? "paused" : "live";
  }, () => "off");
}

/** Before joining: one's own preview, the devices, who is there, and the button to join or to ask (RTC-010). */
function GreenRoom({ backgrounds, meeting, phone, onJoin, onRefresh, noise, mediaPrefs, relayOnly, onRelayOnlyChange, onUpdatePrefs, onMeetingChanged }: {
  backgrounds: Backgrounds; meeting?: MeetingView; phone: boolean; noise: NoisePreference; mediaPrefs: MediaPreferencesState; relayOnly: boolean; onRelayOnlyChange(next: boolean): void; onUpdatePrefs(patch: Partial<MediaPreferencesState>): void; onRefresh(): void;
  onMeetingChanged(next: MeetingView): void;
  /** What is turned on at the moment of joining, and the devices chosen. */
  onJoin(on: { microphone: boolean; camera: boolean }, choice: LocalChoice): void;
}) {
  const t = useT();
  const principal = useSession()?.principal;
  const who = principal?.user;
  const hosting = useHostingAgent(meeting ? { meeting: meeting.id } : undefined);
  const [audio, setAudio] = useState(false);
  const [video, setVideo] = useState(false);
  const [microphone, setMicrophone] = useState<string>();
  const [camera, setCamera] = useState<string>();
  const [speaker, setSpeaker] = useState<string>();
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const view = useRef<HTMLVideoElement>(null);
  const micPreview = usePreviewDevice(useMemo(() =>
    audio ? { audio: audioConstraints(microphone, noise.state().preferred) } : undefined, [audio, microphone, noise]));
  const cameraPreview = usePreviewDevice(useMemo(() =>
    video ? { video: videoConstraints(camera, phone ? facing : undefined) } : undefined, [video, camera, phone, facing]));
  const micState = useTrackState(micPreview.stream?.getAudioTracks()[0]);
  const cameraState = useTrackState(cameraPreview.stream?.getVideoTracks()[0]);

  const devices = useDevices(true, micPreview.stream?.getAudioTracks()[0], cameraPreview.stream?.getVideoTracks()[0]);
  const { requesting, accessProblem, setAccessProblem, allowDevice } = devices;
  const effects = useEffects(backgrounds);
  const [effectsOpen, setEffectsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [preview, setPreview] = useState<MediaStreamTrack>();
  useEffect(() => {
    const input = cameraPreview.stream?.getVideoTracks()[0];
    const element = view.current;
    if (!input || !element || cameraState !== "live") { setPreview(undefined); return; }
    try {
      const effect = backgrounds.process(input);
      const track = effect?.track ?? input;
      element.srcObject = new MediaStream([track]);
      setPreview(track);
      return () => { element.srcObject = null; effect?.stop(); };
    } catch { setPreview(undefined); }
  }, [backgrounds, effects.revision, cameraPreview.stream, cameraState]);

  // What the person turned on in the lobby is on in the call, even if joining before the preview opened; a device that could not be opened or stopped here is not asked for again.
  const join = (event: FormEvent) => {
    event.preventDefault();
    if (elsewhere) return;
    onJoin({ microphone: audio && !micPreview.problem && micState !== "ended", camera: video && !cameraPreview.problem && cameraState !== "ended" },
      { ...(microphone ? { microphone } : {}), ...(camera ? { camera } : {}), ...(speaker ? { speaker } : {}), ...(phone ? { facing } : {}) });
  };
  // Who is not invited and not let in by the meeting's access asks, as Google Meet's button says.
  const guest = principal?.workspace?.role === "guest";
  const asks = meeting && meeting.you === "none" && (meeting.access === "restricted" || guest);
  // One call per browser (RTC-063): while another tab is in one, this one does not join a second.
  const elsewhere = useSyncExternalStore(watchInCall, inCall, () => false);
  const problemText = (problem?: DeviceProblem) => problem ? t(`meet.device.${problem}`) : undefined;
  const cameraNotice = video && (cameraState === "paused" || cameraState === "ended") ? t(`meet.camera.${cameraState}`) : undefined;
  const micNotice = audio && (micState === "paused" || micState === "ended") ? t(`meet.microphone.${micState}`) : undefined;
  const previewFilter = videoFilterOf(mediaPrefs.appearanceTouchUp, mediaPrefs.lightingAdjustment);
  const unlockAudio = devices.microphones.some(device => !device.deviceId);
  const unlockVideo = devices.cameras.some(device => !device.deviceId);
  const permissionError = accessProblem && <p className="mp-problem" role="alert">{problemText(accessProblem)}</p>;
  const options = (items: MediaDeviceInfo[]) => items.length
    ? items.map((device, index) => <option key={device.deviceId || index} value={device.deviceId}>
      {device.label || t("meet.devices.unnamed", { number: index + 1 })}
    </option>)
    : <option value="">{t("meet.device.missing")}</option>;
  const micChoice = unlockAudio
    ? <button type="button" className="mg-access" disabled={requesting} onClick={() => void allowDevice("audio")}>
      <Mic size={18}/>{t("meet.devices.allowAudio")}
    </button>
    : <label><Mic size={18}/><SelectControl aria-label={t("meet.green.microphone")} value={microphone ?? ""} onChange={event => setMicrophone(event.target.value || undefined)} disabled={!devices.microphones.length}>
      {options(devices.microphones)}
    </SelectControl></label>;
  const speakerReason = !canChooseSpeaker() ? t("meet.green.speakerWhy")
    : unlockAudio && !devices.speakers.length ? t("meet.devices.unlock") : undefined;
  const lostSpeaker = speaker && !devices.speakers.some(device => device.deviceId === speaker);
  const outputWarning = lostSpeaker && <p className="mp-problem" role="alert">
    {t("meet.devices.outputFailed")} <button type="button" className="mefx-link" onClick={() => setSpeaker(undefined)}>
      {t("meet.green.systemSpeaker")}
    </button>
  </p>;
  const speakerChoice = <SelectControl aria-label={t("meet.green.speaker")} value={speaker ?? ""}
    onChange={event => setSpeaker(event.target.value || undefined)} disabled={!canChooseSpeaker() || !devices.speakers.length} title={speakerReason}>
    {lostSpeaker && <option disabled value={speaker}>{t("meet.devices.none")}</option>}
    {!canChooseSpeaker() || !devices.speakers.length ? <option value="">{t("meet.green.systemSpeaker")}</option> : options(devices.speakers)}
  </SelectControl>;
  const cameraChoice = unlockVideo
    ? <button type="button" className="mg-access" disabled={requesting} onClick={() => void allowDevice("video")}>
      <Video size={18}/>{t("meet.devices.allowVideo")}
    </button>
    : <label><Video size={18}/><SelectControl aria-label={t("meet.green.camera")} value={camera ?? ""} onChange={event => setCamera(event.target.value || undefined)} disabled={!devices.cameras.length}>
      {options(devices.cameras)}
    </SelectControl></label>;
  return <PageSurface mode="file" app={appById("meet")} title={meeting?.title ?? t("meet.home.product")} chrome={{ bar: false }}>
  <div className="mg-page">
    <header className="mg-bar">
      <a className="mh-logo" href="#/meet"><ProductIcon kind="meet" size={40}/><span>{t("meet.home.product")}</span></a>
      <div className="mh-bar-end"><AccountMenu/></div>
    </header>
    <div className="mg">
      <div className="mg-preview">
        <div className="mg-video" data-lighting={mediaPrefs.lightingAdjustment ? "on" : "off"} data-appearance={mediaPrefs.appearanceTouchUp}>
          {video && cameraState === "live" ? <video ref={view} autoPlay playsInline muted className="mg-self" style={previewFilter ? { filter: previewFilter } : undefined}/> : <div className="mg-off" role="status">{cameraNotice ?? (video ? problemText(cameraPreview.problem) : undefined) ?? t("meet.green.cameraOff")}</div>}
          <span className="mg-name">{who?.name}</span>
          <button type="button" className="mg-more" title={t("meet.float.more")} aria-label={t("meet.float.more")}
            aria-haspopup="dialog" onClick={() => { setEffectsOpen(false); setSettingsOpen(true); }}><EllipsisVertical size={24}/></button>
          <div className="mg-toggles">
            <button type="button" className={`mg-round ${audio ? "" : "off"}`} onClick={() => { setAccessProblem(undefined); setAudio(!audio); }}
              aria-label={audio ? t("meet.control.micOff") : t("meet.control.micOn")} title={problemText(micPreview.problem) ?? (audio ? t("meet.control.micOff") : t("meet.control.micOn"))} aria-pressed={!audio}>
              {audio ? <Mic size={24}/> : <MicOff size={24} filled/>}
              {audio && micState === "live" && <MicrophoneLevel track={micPreview.stream?.getAudioTracks()[0]}/>}
            </button>
            <button type="button" className={`mg-round ${video ? "" : "off"}`} onClick={() => { setAccessProblem(undefined); setVideo(!video); }}
              aria-label={video ? t("meet.control.cameraOff") : t("meet.control.cameraOn")} title={problemText(cameraPreview.problem) ?? (video ? t("meet.control.cameraOff") : t("meet.control.cameraOn"))} aria-pressed={!video}>
              {video ? <Video size={24}/> : <VideoOff size={24} filled/>}
            </button>
            <button type="button" className="mg-round mefx-quick" aria-pressed={effects.mode === "blur"} aria-label={t("meet.effects.blur")}
              title={t("meet.effects.blur")} onClick={() => effects.select(effects.mode === "blur" ? "off" : "blur")}><BlurOn size={24}/></button>
            {phone && <button type="button" className="mg-round" onClick={() => setFacing(facing === "user" ? "environment" : "user")} aria-label={t("meet.control.switchCamera")} title={t("meet.control.switchCamera")}><SwitchCamera size={24}/></button>}
          </div>
        </div>
        {video && !effectsOpen && <BackgroundStatus effects={effects}/>}
        {micNotice && <p role="status">{micNotice}</p>}
        {audio && micPreview.problem && <p className="mp-problem" role="alert">{problemText(micPreview.problem)}</p>}
        {!settingsOpen && permissionError}
        {!settingsOpen && outputWarning}
        <div className="mg-devices">
          {!phone && <>
            {micChoice}
            <div className="mg-output" title={speakerReason}>
              {settingsOpen ? <Volume2 size={18}/> : <SpeakerTest compact sink={speaker}/>}
              {speakerChoice}
            </div>
            {cameraChoice}
          </>}
          <button type="button" className="mefx-open" aria-expanded={effectsOpen} onClick={() => setEffectsOpen(!effectsOpen)}>
            <BackgroundIcon size={18}/>{t("meet.panel.effects")}
          </button>
        </div>
      </div>
      <form className="mg-side" onSubmit={join}>
        <h1>{meeting?.title || t("meet.green.ready")}</h1>
        {meeting && <LobbyPeople meeting={meeting}/>}
        {meeting && (meeting.you === "host" || meeting.you === "cohost") &&
          <LobbyNotes meeting={meeting} onChange={onMeetingChanged} refresh={onRefresh}/>}
        {meeting && <LobbyListening agent={hosting.agent} listening={meeting.call?.listening}/>}
        {elsewhere && <p className="mg-elsewhere" role="status">{t("meet.green.elsewhere")}</p>}
        <button type="submit" className="mg-join" disabled={!meeting || elsewhere} title={elsewhere ? t("meet.green.elsewhere") : undefined}>{asks ? t("meet.green.ask") : t("meet.green.joinNow")}</button>
        <Menu trigger={<>{t("meet.green.otherWays")}<ChevronDown size={20}/></>} triggerClassName="mg-other" align="center"
          entries={[{ id: "present", icon: ScreenShare, disabled: true, onSelect: () => {},
            label: <>{t("meet.green.present")}<small className="mg-present-hint">{t("meet.green.presentWhy")}</small></> }]}/>
      </form>
      {meeting && <div className="mg-options">
        <LobbyAgent meetingView={meeting} agent={hosting.agent} refresh={hosting.refresh} refreshMeeting={onRefresh}/>
        {meeting.you === "host" && <MinutesPosts meeting={meeting}/>}
      </div>}
    </div>
    {settingsOpen && <MeetSettings onClose={() => setSettingsOpen(false)}
      audio={<>
        <div className="mg-devices">{micChoice}</div>
        {permissionError}
        <NoiseCancellation preference={noise} track={micPreview.stream?.getAudioTracks()[0]} replace={micPreview.replaceMicrophone} busy={audio && !micPreview.stream && !micPreview.problem} onPersist={(value) => onUpdatePrefs({ noiseSuppression: value })}/>
        <AudioEnhancementControl prefs={mediaPrefs} onChange={onUpdatePrefs}/>
        <div className="mg-devices"><label title={speakerReason}><Volume2 size={18}/>{speakerChoice}</label></div>
        {outputWarning}
        {speakerReason && <p className="mh-hint">{speakerReason}</p>}
        {audio && micPreview.problem && <p role="alert">{problemText(micPreview.problem)}</p>}
        <SpeakerTest sink={speaker}/>
      </>}
      video={<>
        <div className="mg-devices">{cameraChoice}</div>
        {permissionError}
        {video && cameraPreview.problem && <p role="alert">{problemText(cameraPreview.problem)}</p>}
        <div className="mefx-view"><BackgroundPreview track={preview} mirror={facing !== "environment"} filter={previewFilter}/></div>
        <VideoEnhancementControls prefs={mediaPrefs} onChange={onUpdatePrefs}/>
        <button type="button" className="mefx-link" onClick={() => { setSettingsOpen(false); setEffectsOpen(true); }}>
          <BackgroundIcon size={20}/>{t("meet.panel.effects")}
        </button>
      </>}
      lobby={{
        network: <LobbyNetworkCheck relayOnly={relayOnly} onRelayOnlyChange={onRelayOnlyChange}/>,
        after: meeting?.you === "host" && <AfterMeetingControls meeting={meeting} onMeetingChanged={onMeetingChanged}/>,
      }}/>}
    {effectsOpen && <BackgroundPanel effects={effects} prefs={mediaPrefs} onChange={onUpdatePrefs}
      track={preview} mirror={facing !== "environment"} onClose={() => setEffectsOpen(false)}/>}
  </div>
  </PageSurface>;
}

function Ended({ title, text, again }: { title: string; text?: string; again?: () => void }) {
  const t = useT();
  return <PageSurface mode="file" app={appById("meet")} title={title} chrome={{ bar: false }}>
  <div className="mg-page">
    <header className="mg-bar">
      <a className="mh-logo" href="#/meet"><ProductIcon kind="meet" size={40}/><span>{t("meet.home.product")}</span></a>
      <div className="mh-bar-end"><AccountMenu/></div>
    </header>
    <div className="me" role="status">
      <h1>{title}</h1>
      {text && <p>{text}</p>}
      <div className="me-actions">
        {again && <button type="button" className="me-again" onClick={again}>{t("meet.ended.rejoin")}</button>}
        <button type="button" className="me-home" onClick={() => go("")}>{t("meet.ended.home")}</button>
      </div>
    </div>
  </div>
  </PageSurface>;
}


function People({ snapshot, meeting, host, may, microphoneOn, agentState, hosting, onFloorChanged, onMeetingChanged }: {
  snapshot: CallSnapshot; meeting?: MeetingView; host: boolean; may(action: CallAction): boolean; microphoneOn?: (id: string) => boolean;
  agentState(participant: string): AgentState | undefined; hosting?: HostingAgent; onFloorChanged?: () => void; onMeetingChanged?: () => void;
}) {
  const t = useT();
  const [problem, setProblem] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const locale = useLocale();
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviting, setInviting] = useState(false);
  const act = async (work: () => Promise<unknown>) => { setProblem(undefined); try { await work(); onFloorChanged?.(); onMeetingChanged?.(); } catch (error) { setProblem(errorText(error)); } };
  const call = snapshot.call.id;
  const waiting = snapshot.participants.filter((entry) => entry.admission === "waiting");
  const inCall = snapshot.participants.filter((entry) => entry.admission === "admitted");
  const query = search.trim().toLocaleLowerCase(locale);
  const shown = query ? inCall.filter(person => person.user.name.toLocaleLowerCase(locale).includes(query)) : inCall;
  const hands = inCall.flatMap(p => p.hand !== undefined && p.handRevision !== undefined
    ? [{ user: p.user.id, revision: p.handRevision, name: p.user.name, raisedAt: p.hand }] : [])
    .sort((a, b) => a.raisedAt - b.raisedAt || a.user.localeCompare(b.user));
  const lower = (items: RaisedHand[]) => act(() => callCapability("rtc.hand.lower", {
    call, hands: items.map(({ user, revision }) => ({ user, revision })),
  }));
  const invited = snapshot.invitations.filter((entry) => entry.state === "offered");
  const externalInvitees = meeting?.externalInvitees ?? [];
  const isPrimaryHost = meeting?.you === "host";
  const inviteExternal = async (event: FormEvent) => {
    event.preventDefault();
    if (!meeting || !inviteEmail.trim() || inviting) return;
    setInviting(true);
    setProblem(undefined);
    try {
      await callCapability("meet.external.invite", { meeting: meeting.id, email: inviteEmail.trim() });
      setInviteEmail("");
      onMeetingChanged?.();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setInviting(false);
    }
  };

  function personRow(entry: CallSnapshot["participants"][number]) {
    if (entry.kind === "agent") {
      const summary = hosting?.agents?.find(item => item.participant.id === entry.id);
      const hasFloor = Boolean(summary && hosting?.floor?.delegation === summary.delegation);
      return <AgentPerson key={entry.id} person={entry} state={agentState(entry.id)} call={call} host={host} summary={summary} hasFloor={hasFloor} onFloorChanged={onFloorChanged}/>;
    }

    const { id, name, picture } = entry.user;
    const mine = entry.id === snapshot.you.participant;
    const canModerate = !mine && !hosts(entry.role);
    const actions: MenuEntry[] = [];
    if (!mine && isPrimaryHost && meeting && entry.role !== "guest") {
      const delegate = (role: "host" | "cohost" | "participant") => act(() =>
        callCapability("meet.host.delegate", { meeting: meeting.id, call, user: id, role }));
      const cohost = entry.role === "cohost";
      actions.push(
        { id: "cohost", label: t(cohost ? "meet.people.removeCohost" : "meet.people.makeCohost"), onSelect: () => void delegate(cohost ? "participant" : "cohost") },
        { id: "host", label: t("meet.people.transferHost"), onSelect: () => void delegate("host") },
      );
    }
    if (canModerate && may("call.remove")) {
      actions.push({ id: "remove", label: t("meet.people.remove", { name }), danger: true,
        onSelect: () => void act(() => callCapability("rtc.participant.remove", { call, participant: entry.id })) });
    }
    const mic = microphoneOn?.(entry.id);
    const details = [
      entry.role !== "participant" && t(`meet.role.${entry.role}`),
      entry.endpoints.length > 1 && t("meet.people.devices", { count: entry.endpoints.length }),
    ].filter(Boolean).join(" · ");
    return <li key={entry.id} className="mp-person">
      <Avatar id={id} name={name} picture={picture} size={32}/>
      <span className="mp-identity">
        <span title={name}>{name}{mine && ` (${t("meet.call.you")})`}</span>
        {details && <small>{details}</small>}
        {entry.stopped.audio && <small>{t("meet.people.audioStopped")}</small>}
      </span>
      {canModerate && may("call.mute") && !entry.stopped.audio
        ? <button type="button" className="mp-icon" aria-label={t("meet.people.mute", { name })} title={t("meet.people.mute", { name })}
            onClick={() => void act(() => callCapability("rtc.participant.restrict", { call, participant: entry.id, stop: ["audio"] }))}><MicOff size={20}/></button>
        : mic !== undefined && <span className="mp-mic" role="img" aria-label={t(mic ? "meet.call.micOn" : "meet.call.micOff")}>
            {mic ? <Mic size={18}/> : <MicOff size={18}/>}
          </span>}
      {actions.length > 0 && <Menu entries={actions} trigger={<EllipsisVertical size={20}/>} triggerClassName="mp-icon"
        triggerLabel={t("meet.people.actions", { name })} className="mp-actions"/>}
    </li>;
  }

  return <div className="mp">
    {host && meeting ? (
      <>
        <button type="button" className="mp-add" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          <UserPlus size={20}/>{t("meet.people.add")}
        </button>
        {adding && (
          <form className="mp-external-invite" onSubmit={inviteExternal} data-testid="external-invite-form">
            <label className="mp-external-label" htmlFor="mp-external-email"><UserPlus size={18}/>{t("meet.people.inviteExternal")}</label>
            <div className="mp-external-row">
              <PeoplePicker
                inputId="mp-external-email"
                value={inviteEmail}
                onValueChange={setInviteEmail}
                label={t("meet.people.externalEmailPlaceholder")}
                placeholder={t("meet.people.externalEmailPlaceholder")}
                kinds={["person"]}
                includeContacts
                showSourceBadge
                disabled={inviting}
                onPick={(entry) => {
                  const target = entry.email ?? entry.emails?.[0] ?? "";
                  if (target) setInviteEmail(target);
                }}
              />
              <button type="submit" disabled={inviting || !inviteEmail.trim()}>{t("meet.people.inviteSend")}</button>
            </div>
            {externalInvitees.length > 0 && (
              <ul className="mp-external-list" data-testid="external-invite-list">
                {externalInvitees.map((ext) => (
                  <li key={ext.id}>
                    <span>{ext.email}</span>
                    <button
                      type="button"
                      className="mp-icon"
                      aria-label={t("meet.people.revokeExternal", { email: ext.email })}
                      onClick={() => void act(() => callCapability("meet.external.revoke", { meeting: meeting.id, email: ext.email }))}
                    >
                      <X size={20}/>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </form>
        )}
      </>
    ) : may("call.invite") && snapshot.call.mode !== "direct" ? <>
      <button type="button" className="mp-add" disabled aria-describedby="mp-invite-reason"><UserPlus size={20}/>{t("meet.people.add")}</button>
      <p id="mp-invite-reason">{t("meet.people.inviteUnavailable")}</p>
    </> : null}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
    {host && waiting.length > 0 && <section>
      <h3>{t("meet.people.waiting")}</h3>
      <ul>{waiting.map((entry) => <li key={entry.id} className="mp-person">
        <Avatar id={entry.user.id} name={entry.user.name} picture={entry.user.picture} size={32}/><span>{entry.user.name}</span>
        <button type="button" className="mp-deny" onClick={() => act(() => callCapability("rtc.participant.admit", { call, participant: entry.id, admit: false }))}>{t("meet.people.deny")}</button>
        <button type="button" className="mp-admit" onClick={() => act(() => callCapability("rtc.participant.admit", { call, participant: entry.id, admit: true }))}>{t("meet.people.admit")}</button>
      </li>)}</ul>
    </section>}
    {hands.length > 0 && <section aria-label={t("meet.people.hands")}>
      <div className="mp-hands-heading">
        <h3>{t("meet.people.hands")}</h3>
        {host && hands.length > 1 && <button type="button" className="mp-deny" onClick={() => void lower(hands)}>{t("meet.people.lowerAll")}</button>}
      </div>
      <ol>{hands.map(hand => <li key={hand.user} className="mp-person">
        <Hand size={20}/><span>{hand.name}</span>
        {host && <button type="button" className="mp-icon" aria-label={t("meet.people.lowerHand", { name: hand.name })}
          title={t("meet.people.lowerHand", { name: hand.name })} onClick={() => void lower([hand])}><ChevronDown size={20}/></button>}
      </li>)}</ol>
    </section>}
    <section className="mp-roster">
      <label className="mp-search">
        <Search size={20}/>
        <input type="search" value={search} aria-label={t("meet.people.search")} placeholder={t("meet.people.search")}
          onChange={event => setSearch(event.target.value)}/>
      </label>
      <h3>{t("meet.people.inCall")} · {shown.length}</h3>
      {shown.length ? <ul>{shown.map(personRow)}</ul> : <p role="status">{t("meet.people.noMatches")}</p>}
    </section>
    {invited.length > 0 && <section>
      <h3>{t("meet.people.invited")}</h3>
      <ul>{invited.map((entry) => <li key={entry.invitee.id} className="mp-person"><Avatar id={entry.invitee.id} name={entry.invitee.name} size={32}/><span>{entry.invitee.name}<small>{t("meet.people.ringing")}</small></span></li>)}</ul>
    </section>}
  </div>;
}

interface Message { files?: string[]; id: string; author: { id: string; name: string }; byAgent?: boolean; text: string; at: number }

function Chat({ call, workspaceChat }: { call: string; workspaceChat: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [messages, setMessages] = useState<Message[]>([]);
  const [picking, setPicking] = useState(false);
  const [files, setFiles] = useState<{ id: string; name: string }[]>([]);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string>();
  const end = useRef<HTMLDivElement>(null);
  const read = useCallback(() => { void callCapability<{ messages: Message[] }>("meet.message.list", { call }).then((answer) => setMessages(answer.messages), () => undefined); }, [call]);
  useEffect(read, [read]);
  useLiveEvents([MEET_EVENTS.messagePosted], useCallback((event: EventEnvelope) => { if (event.subject === call) read(); }, [call, read]), read);
  useEffect(() => { end.current?.scrollIntoView?.({ block: "end" }); }, [messages]);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (sending || !text.trim() && !files.length) return;
    setSending(true);
    try { await callCapability("meet.message.post", { call, text, ...(files.length ? { files: files.map(({ id }) => id) } : {}) }); setFiles([]); setText(""); read(); } catch (error) { setProblem(errorText(error)); } finally { setSending(false); }
  };
  const time = displayDateFormatter(locale, { hour: "numeric", minute: "2-digit" });
  return <div className="mm">
    <p className="mm-note">{t("meet.chat.note")}</p>
    {workspaceChat && <a className="mm-workspace" href="#/chat" target="_blank" rel="noopener noreferrer">{t("meet.chat.openWorkspace")}</a>}
    <ol className="mm-list">{messages.map((message) => <li key={message.id} data-by-agent={message.byAgent ? "true" : undefined}><strong>{message.author.name}{message.byAgent && <> <AgentMark/></>}</strong><time>{time(message.at)}</time><p>{message.text}</p><DriveLinkCards text={message.text} files={message.files}/></li>)}<div ref={end}/></ol>
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
    {files.map((file) => <button type="button" key={file.id} disabled={sending} onClick={() => setFiles(files.filter((entry) => entry.id !== file.id))}>{file.name} ×</button>)}
    {picking && <FilePicker multiple protectedFiles limit={20} already={files.map(({ id }) => id)}
      uploadFolder={async () => (await callCapability<{ folder: string }>("meet.upload.prepare", { call })).folder}
      onClose={() => setPicking(false)} onPick={({ files: chosen }) => { setFiles([...files, ...chosen]); setPicking(false); }}/>}
    <form className="mm-send" onSubmit={send}>
      <button type="button" disabled={sending || files.length >= 20} onClick={() => setPicking(true)}>{t("meet.attach")}</button>
      <input disabled={sending} value={text} onChange={(event) => setText(event.target.value)} placeholder={t("meet.chat.placeholder")} aria-label={t("meet.chat.placeholder")} maxLength={4000}/>
      <button type="submit" disabled={sending || !text.trim() && !files.length} aria-label={t("meet.chat.send")} title={t("meet.chat.send")}>{t("meet.chat.send")}</button>
    </form>
  </div>;
}

function Details({ meeting, call }: { meeting?: MeetingView; call: CallView }) {
  const t = useT();
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    let active = true;
    const read = () => callCapability<{ files: string[] }>("meet.file.list", { call: call.id }).then((page) => { if (active) setFiles(page.files); }, () => { if (active) setFiles([]); });
    void read();
    return () => { active = false; };
  }, [call.id, call.state]);
  const link = meeting ? `${location.origin}${location.pathname}#/meet/${meeting.code}` : `${location.origin}${location.pathname}#/meet/call/${call.id}`;
  return <div className="mi">
    {files.length > 0 && <section><h3>{t("meet.callFiles")}</h3><DriveLinkCards files={files}/></section>}
    <h3>{t("meet.info.joining")}</h3>
    <p className="mi-link">{link}</p>
    <button type="button" className="mi-copy" onClick={() => void navigator.clipboard?.writeText(link)}><Copy size={20}/>{t("meet.info.copy")}</button>
    {meeting && <p className="mi-code">{t("meet.info.code", { code: meeting.code })}</p>}
    {call.maxDurationMinutes !== undefined && <p className="mi-duration" data-testid="call-max-duration">{t("meet.info.maxDuration", { hours: Math.floor(call.maxDurationMinutes / 60), minutes: call.maxDurationMinutes })}</p>}
    <p className="mi-note">{t("meet.info.files")}</p>
    <MeetingRecordings origin={call.origin} call={call.id}/>
  </div>;
}

function Host({ snapshot, meeting, reactionsEnabled, onReactionsToggle, onMeetingChanged }: { snapshot: CallSnapshot; meeting?: MeetingView; reactionsEnabled: boolean; onReactionsToggle(enabled: boolean): void; onMeetingChanged?: () => void }) {
  const t = useT();
  const [problem, setProblem] = useState<string>();
  const [allowAttending, setAllowAttending] = useState(meeting?.allowAttendingAgents !== false);
  const [access, setAccess] = useState<"open" | "trusted" | "restricted">(meeting?.access ?? "trusted");
  const [guestsAllowed, setGuestsAllowed] = useState(meeting?.guests ?? true);
  const [autoCapture, setAutoCapture] = useState(meeting?.autoCapture ?? {});
  const autoCaptureRef = useRef(autoCapture);
  autoCaptureRef.current = autoCapture;
  const pendingMeetingUpdates = useRef(0);
  useEffect(() => { setAllowAttending(meeting?.allowAttendingAgents !== false); }, [meeting?.allowAttendingAgents]);
  useEffect(() => {
    if (meeting && pendingMeetingUpdates.current === 0) {
      setAccess(meeting.access);
      setGuestsAllowed(meeting.guests);
      setAutoCapture(meeting.autoCapture ?? {});
    }
  }, [meeting]);
  const policy = snapshot.call.policy;
  const update = async (change: Record<string, unknown>) => {
    setProblem(undefined);
    try { await callCapability("rtc.call.update", { call: snapshot.call.id, ...change }); } catch (error) { setProblem(errorText(error)); }
  };
  const updateMeeting = async (change: Record<string, unknown>) => {
    if (!meeting) return;
    setProblem(undefined);
    pendingMeetingUpdates.current += 1;
    try {
      await callCapability("meet.meeting.update", { meeting: meeting.id, ...change });
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      pendingMeetingUpdates.current -= 1;
      if (pendingMeetingUpdates.current === 0) onMeetingChanged?.();
    }
  };
  const changeAutoCapture = (patch: Partial<NonNullable<MeetingView["autoCapture"]>>) => {
    const next = { ...autoCaptureRef.current, ...patch };
    autoCaptureRef.current = next;
    setAutoCapture(next);
    void updateMeeting({ autoCapture: next });
  };
  const updateAttending = async (allowed: boolean) => {
    if (!meeting) return;
    setProblem(undefined);
    setAllowAttending(allowed);
    try {
      await callCapability("meet.meeting.update", { meeting: meeting.id, allowAttendingAgents: allowed });
      onMeetingChanged?.();
    } catch (error) {
      setAllowAttending(!allowed);
      setProblem(errorText(error));
    }
  };
  const toggles: [string, "screen" | "audio" | "video"][] = [["meet.host.screen", "screen"], ["meet.host.audio", "audio"], ["meet.host.video", "video"]];
  return <div className="mhc">
    <p>{t("meet.host.intro")}</p>
    <label className="mhc-row"><span><Lock size={20}/>{t("meet.host.lock")}</span>
      <input type="checkbox" role="switch" checked={policy.locked} onChange={(event) => void update({ locked: event.target.checked })} aria-label={t("meet.host.lock")}/></label>
    {meeting && (meeting.you === "host" || meeting.you === "cohost") && (
      <>
        <label className="mhc-select">
          <span>{t("meet.host.accessPolicy")}</span>
          <SelectControl
            data-testid="host-access-select"
            aria-label={t("meet.host.accessPolicy")}
            value={access}
            onChange={(event) => {
              const next = event.target.value as "open" | "trusted" | "restricted";
              setAccess(next);
              void updateMeeting({ access: next });
            }}
          >
            <option value="open">{t("meet.host.access.open")}</option>
            <option value="trusted">{t("meet.host.access.trusted")}</option>
            <option value="restricted">{t("meet.host.access.restricted")}</option>
          </SelectControl>
        </label>
        <label className="mhc-row"><span>{t("meet.host.allowGuests")}</span>
          <input type="checkbox" role="switch" data-testid="host-allow-guests" checked={guestsAllowed}
            onChange={(event) => { setGuestsAllowed(event.target.checked); void updateMeeting({ guests: event.target.checked }); }} aria-label={t("meet.host.allowGuests")}/></label>
        <label className="mhc-row"><span>{t("meet.host.allowAttendingAgents")}</span>
          <input type="checkbox" role="switch" data-testid="host-allow-attending" checked={allowAttending}
            onChange={(event) => void updateAttending(event.target.checked)} aria-label={t("meet.host.allowAttendingAgents")}/></label>
      </>
    )}
    {meeting?.you === "host" && <AttendanceControl key={snapshot.call.id} meeting={meeting.id} call={snapshot.call.id}/>}
    {meeting && (meeting.you === "host" || meeting.you === "cohost") && (
      <section className="mhc-autocapture" data-testid="host-autocapture">
        <h3>{t("meet.host.autoCapture.title")}</h3>
        <label className="mhc-row"><span>{t("meet.host.autoCapture.recording")}</span>
          <input type="checkbox" role="switch" data-testid="autocapture-recording" checked={Boolean(autoCapture.recording)}
            onChange={(event) => changeAutoCapture({ recording: event.target.checked })}
            aria-label={t("meet.host.autoCapture.recording")}/></label>
        <label className="mhc-row"><span>{t("meet.host.autoCapture.transcript")}</span>
          <input type="checkbox" role="switch" data-testid="autocapture-transcript" checked={Boolean(autoCapture.transcript)}
            onChange={(event) => changeAutoCapture({ transcript: event.target.checked })}
            aria-label={t("meet.host.autoCapture.transcript")}/></label>
        <label className="mhc-row"><span>{t("meet.host.autoCapture.notes")}</span>
          <input type="checkbox" role="switch" data-testid="autocapture-notes" checked={Boolean(autoCapture.notes)}
            onChange={(event) => changeAutoCapture({ notes: event.target.checked })}
            aria-label={t("meet.host.autoCapture.notes")}/></label>
        <label className="mhc-select">
          <span>{t("meet.recording.qualityLabel")}</span>
          <SelectControl
            data-testid="autocapture-quality"
            aria-label={t("meet.recording.qualityLabel")}
            value={autoCapture.quality ?? "standard"}
            onChange={(event) => changeAutoCapture({ quality: event.target.value as RecordingQuality })}
          >
            {recordingQualities.map((option) => <option key={option} value={option}>{t(`meet.recording.quality.${option}`)}</option>)}
          </SelectControl>
        </label>
      </section>
    )}
    <h3>{t("meet.host.letEveryone")}</h3>
    {toggles.map(([label, kind]) => <label key={kind} className="mhc-row"><span>{t(label)}</span>
      <input type="checkbox" role="switch" checked={policy.publish[kind] === "everyone"} onChange={(event) => void update({ publish: { [kind]: event.target.checked ? "everyone" : "hosts" } })} aria-label={t(label)}/></label>)}
    <label className="mhc-row"><span>{t("meet.host.reactions")}</span>
      <input type="checkbox" role="switch" checked={reactionsEnabled} onChange={(event) => onReactionsToggle(event.target.checked)} aria-label={t("meet.host.reactions")} data-testid="host-reactions-toggle"/></label>
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </div>;
}

const subscribeMeetingSounds = (listener: () => void) => subscribeSoundChannel("meet", listener);
const meetingSounds = () => isSoundChannelEnabled("meet");
