import { useCallback, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { appById, type AppIdentity, type AppMarkProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { WorkspaceSearch } from "@open-workspace/client-core/knowledge";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { ChevronDown, Mic, MicOff, Search } from "@open-workspace/client-core/ui/icons";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { listen } from "@open-workspace/client-core/voice";
import { lectureFileTitle } from "@open-workspace/core/call-presentation";
import { COPILOT_VOICE_USE, type VoiceState } from "@open-workspace/core/voice";
import { MeetingAgentReply, type MeetingRun } from "./MeetingAgentReply";
import { listenForWakeName } from "./call/wake-name";

type Phase = "off" | "starting" | "listening" | "transcribing";

interface Microphone { anchor: HTMLElement | null; call: string; endpoint: string; track?: MediaStreamTrack; onLectureFile?(title: string): void }

export function MeetingAgent(props: Microphone) {
  const app = appById("agent");
  if (!app?.Identity || !app.Mark) return null;
  const { Identity, Mark } = app;
  return <Identity>{identity => <Listener key={identity?.id} {...props} identity={identity} Mark={Mark}/>}</Identity>;
}

function Listener({ anchor, call, endpoint, track, onLectureFile, identity, Mark }: Microphone & { identity?: AppIdentity; Mark: ComponentType<AppMarkProps> }) {
  const t = useT(), session = useSession();
  const workspace = session?.principal?.workspace?.id;
  const [toolsOpen, setToolsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("off");
  const name = identity?.name;
  const listeningName = useRef<string>(undefined);
  const [waiting, setWaiting] = useState(false);
  const [problem, setProblem] = useState("");
  const [sending, setSending] = useState(false);
  const [submitted, setSubmitted] = useState<MeetingRun>();
  const picker = useRef(onLectureFile);
  picker.current = onLectureFile;
  const latestTurn = useRef(0);
  const forget = useCallback(() => setSubmitted(undefined), []);
  const lease = useRef(0);
  const cancel = useRef<(() => void) | undefined>(undefined);
  // The listener belongs to the endpoint, never to either window that displays its controls.
  useLayoutEffect(() => {
    stop();
    if (!track) return;
    track.addEventListener("ended", stop);
    track.addEventListener("mute", stop);
    return () => {
      track.removeEventListener("ended", stop);
      track.removeEventListener("mute", stop);
    };
  }, [track]);
  useLayoutEffect(() => { setToolsOpen(false); }, [anchor]);
  function stop() {
    ++lease.current;
    listeningName.current = undefined;
    cancel.current?.();
    cancel.current = undefined;
    setSending(false);
    setPhase("off");
  }
  useLayoutEffect(() => {
    if (!listeningName.current || (identity?.active && listeningName.current === name)) return;
    // A partial turn or a pending follow-up belongs to the previous wake name.
    stop();
    if (identity?.active) void start();
  }, [name, identity?.active]);
  useLayoutEffect(() => {
    function leave() { ++lease.current; cancel.current?.(); forget(); }
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); leave(); };
  }, [forget]);
  async function start() {
    if (!track || !name || !identity?.active) return;
    listeningName.current = name;
    const current = ++lease.current;
    const active = () => current === lease.current && track.enabled && !track.muted && track.readyState === "live";
    setPhase("starting"); setProblem(""); forget();
    try {
      const [conversation, voice] = await Promise.all([
        callCapability<{ generation?: number }>("copilot.agent.conversation.get", { includeNotices: false }),
        callCapability<VoiceState>("models.voice.get", { use: COPILOT_VOICE_USE, recognizers: [] }),
      ]);
      if (!active()) {
        if (current === lease.current) stop();
        return;
      }
      if (voice.state !== "ready") throw Error(voice.reason || t("meet.agent.unavailable"));
      cancel.current = listenForWakeName({
        name, now: Date.now, waiting: setWaiting,
        capture: events => listen({ use: COPILOT_VOICE_USE, hints: [name] }, events, track),
        id: () => crypto.randomUUID(),
        async submit(utterance, prompt) {
          if (!active()) return;
          const turn = ++latestTurn.current;
          forget();
          const title = lectureFileTitle(prompt);
          if (title && picker.current) {
            setSending(false);
            picker.current(title);
            return;
          }
          setSending(true);
          const run = await callCapability<Pick<MeetingRun, "id" | "session">>("copilot.meeting.ask", { call, endpoint, utterance, prompt, generation: conversation.generation ?? 0 });
          if (!active() || turn !== latestTurn.current) return;
          setSending(false);
          setSubmitted({ id: run.id, session: run.session, generation: conversation.generation ?? 0 });
        },
        phase: setPhase,
        failed(detail) { if (current === lease.current) { stop(); setProblem(detail || t("meet.agent.failed")); } },
      });
    } catch (error) { if (current === lease.current) { stop(); setProblem(errorText(error)); } }
  }
  const enabled = phase !== "off";
  const action = name ? t(enabled ? "meet.agent.stop" : "meet.agent.start", { name }) : t("meet.agent.unavailable");
  let status = t("meet.agent.starting");
  if (name && waiting) status = t("meet.agent.awaiting", { name });
  else if (phase === "transcribing") status = t("workspace.voice.transcribing");
  else if (name && phase === "listening") status = t("meet.agent.listening", { name });
  const label = name ? t("meet.agent.tools", { name }) : t("meet.agent.unavailable");
  const hint = !identity?.active ? t("meet.agent.unavailable") : track ? undefined : t("meet.agent.micNeeded");
  const disclosure = t("meet.agent.disclosure");
  const face = <Mark size={20} state={problem ? "blocked" : waiting ? "waiting" : phase === "transcribing" ? "thinking" : "idle"}/>;
  if (!anchor) return null;
  if (sending) status = t("meet.agent.working");
  else if (name && !waiting && phase === "listening" && anchor.closest(".mc-float, .mc-window")) {
    status = t("meet.agent.listeningShort", { name });
  }
  const ownerDocument = anchor.ownerDocument;
  return createPortal(<div className="mc-private">
    <Popover ownerDocument={ownerDocument} open={toolsOpen} onOpenChange={setToolsOpen} triggerLabel={label} triggerClassName={enabled ? "mc-listening" : ""}
      trigger={<>{face}<span>{name}</span><ChevronDown size={18}/></>} className="mc-private-tools">
      {ownerDocument === document && name && identity?.active && workspace && <button type="button" onClick={() => { setToolsOpen(false); setSearchOpen(true); }}>
        <Search size={20}/>{t("workspace.search.meetingAction", { name })}
      </button>}
      <button type="button" aria-pressed={enabled} disabled={!!hint} aria-description={disclosure} onClick={() => {
        setToolsOpen(false);
        if (enabled) stop();
        else void start();
      }}>
        {enabled ? <MicOff size={20}/> : <Mic size={20}/>}{action}
      </button>
      <p>{hint ?? disclosure}</p>
    </Popover>
    {searchOpen && workspace && identity?.active && <WorkspaceSearch key={workspace + call + identity.id}
      scope={{ place: { workspace, type: "rtc.call", id: call }, label: t("workspace.search.meeting") }}
      newTab close={() => setSearchOpen(false)}/>}
    {(enabled || problem || submitted) && <div className="mc-agent-status" hidden={toolsOpen || searchOpen}>
      {enabled && <><span role="status">{status}</span>
        <button type="button" className="mc-agent-disclosure" aria-label={action} onClick={stop}>{t("meet.agent.stopNow")}</button></>}
      {problem && <span role="alert">{problem}</span>}
      {submitted && <MeetingAgentReply ownerDocument={ownerDocument} key={submitted.id} task={submitted} forget={forget}/>}
    </div>}
  </div>, anchor);
}
