import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Assistant } from "@open-workspace/client-core/ui/icons";
import { listen } from "@open-workspace/client-core/voice";
import { COPILOT_VOICE_USE, type VoiceState } from "@open-workspace/core/voice";
import { MeetingAgentReply, type MeetingRun } from "./MeetingAgentReply";
import { listenForWakeName } from "./call/wake-name";

type Phase = "off" | "starting" | "listening" | "transcribing";

export function MeetingAgent({ call, endpoint, track }: { call: string; endpoint: string; track?: MediaStreamTrack }) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>("off");
  const [name, setName] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [problem, setProblem] = useState("");
  const [submitted, setSubmitted] = useState<MeetingRun>();
  const latestTurn = useRef(0);
  const forget = useCallback(() => setSubmitted(undefined), []);
  const lease = useRef(0);
  const cancel = useRef<(() => void) | undefined>(undefined);
  function stop() {
    ++lease.current;
    cancel.current?.();
    cancel.current = undefined;
    setPhase("off");
  }
  useLayoutEffect(() => {
    function leave() { ++lease.current; cancel.current?.(); forget(); }
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); leave(); };
  }, [forget]);
  async function start() {
    if (!track) return;
    const current = ++lease.current;
    const active = () => current === lease.current && track.enabled && !track.muted && track.readyState === "live";
    setPhase("starting"); setProblem(""); forget();
    try {
      const [profile, conversation, voice] = await Promise.all([
        callCapability<{ name: string; state: string }>("copilot.agent.get"),
        callCapability<{ generation?: number }>("copilot.agent.conversation.get", { includeNotices: false }),
        callCapability<VoiceState>("models.voice.get", { use: COPILOT_VOICE_USE, recognizers: [] }),
      ]);
      if (!active()) return;
      if (profile.state !== "active" || voice.state !== "ready") throw Error(voice.reason || t("meet.agent.unavailable"));
      setName(profile.name);
      cancel.current = listenForWakeName({
        name: profile.name, now: Date.now, waiting: setWaiting,
        capture: events => listen({ use: COPILOT_VOICE_USE, hints: [profile.name] }, events, track),
        id: () => crypto.randomUUID(),
        async submit(utterance, prompt) {
          if (!active()) return;
          const turn = ++latestTurn.current;
          forget();
          const run = await callCapability<Pick<MeetingRun, "id" | "session">>("copilot.meeting.ask", { call, endpoint, utterance, prompt, generation: conversation.generation ?? 0 });
          if (active() && turn === latestTurn.current) setSubmitted({ id: run.id, session: run.session, generation: conversation.generation ?? 0 });
        },
        phase: setPhase,
        failed(detail) { if (current === lease.current) { stop(); setProblem(detail || t("meet.agent.failed")); } },
      });
    } catch (error) { if (current === lease.current) { stop(); setProblem(errorText(error)); } }
  }
  const enabled = phase !== "off";
  const action = t(enabled ? "meet.agent.stop" : "meet.agent.start");
  let status = t("meet.agent.starting");
  if (waiting) status = t("meet.agent.awaiting", { name });
  else if (phase === "transcribing") status = t("workspace.voice.transcribing");
  else if (name && phase === "listening") status = t("meet.agent.listening", { name });
  let hint = t("meet.agent.disclosure");
  if (!track) hint = t("meet.agent.micNeeded");
  else if (enabled) hint = action;
  return <div className="mc-agent">
    <button type="button" className={`mc-button${enabled ? " on" : ""}`} aria-label={action} aria-pressed={enabled}
      aria-description={t("meet.agent.disclosure")}
      title={hint} disabled={!track} onClick={() => enabled ? stop() : void start()}><Assistant size={22}/></button>
    {(enabled || problem || submitted) && <div className="mc-agent-status">
      {enabled && <span role="status">{status}</span>}
      {problem && <span role="alert">{problem}</span>}
      {submitted && <MeetingAgentReply key={submitted.id} task={submitted} forget={forget}/>}
    </div>}
  </div>;
}
