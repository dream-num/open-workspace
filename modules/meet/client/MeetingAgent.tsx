import { useLayoutEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Assistant } from "@open-workspace/client-core/ui/icons";
import { listen } from "@open-workspace/client-core/voice";
import type { VoiceState } from "@open-workspace/core/voice";
import { listenForWakeName } from "./call/wake-name";

const voiceUse = ["copilot", "voice"].join(".");
type Phase = "off" | "starting" | "listening" | "transcribing";

export function MeetingAgent({ call, endpoint, track }: { call: string; endpoint: string; track?: MediaStreamTrack }) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>("off");
  const [name, setName] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [problem, setProblem] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const lease = useRef(0);
  const cancel = useRef<(() => void) | undefined>(undefined);
  function stop() {
    ++lease.current;
    cancel.current?.();
    cancel.current = undefined;
    setPhase("off");
  }
  useLayoutEffect(() => {
    function leave() { ++lease.current; cancel.current?.(); }
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); leave(); };
  }, []);
  async function start() {
    if (!track) return;
    const current = ++lease.current;
    const active = () => current === lease.current && track.enabled && !track.muted && track.readyState === "live";
    setPhase("starting"); setProblem(""); setSubmitted(false);
    try {
      const [profile, conversation, voice] = await Promise.all([
        callCapability<{ name: string; state: string }>("copilot.agent.get"),
        callCapability<{ generation?: number }>("copilot.agent.conversation.get", { includeNotices: false }),
        callCapability<VoiceState>("models.voice.get", { use: voiceUse, recognizers: [] }),
      ]);
      if (!active()) return;
      if (profile.state !== "active" || voice.state !== "ready") throw Error(voice.reason || t("meet.agent.unavailable"));
      setName(profile.name);
      cancel.current = listenForWakeName({
        name: profile.name, now: Date.now, waiting: setWaiting,
        capture: events => listen({ use: voiceUse, hints: [profile.name] }, events, track),
        id: () => crypto.randomUUID(),
        async submit(utterance, prompt) {
          if (!active()) return;
          await callCapability("copilot.meeting.ask", { call, endpoint, utterance, prompt, generation: conversation.generation ?? 0 });
          if (active()) setSubmitted(true);
        },
        phase: setPhase,
        failed(detail) { if (current === lease.current) { stop(); setProblem(detail || t("meet.agent.failed")); } },
      });
    } catch (error) { if (current === lease.current) { stop(); setProblem(errorText(error)); } }
  }
  const enabled = phase !== "off";
  const action = t(enabled ? "meet.agent.stop" : "meet.agent.start");
  return <div className="mc-agent">
    <button type="button" className={`mc-button${enabled ? " on" : ""}`} aria-label={action} aria-pressed={enabled}
      title={track ? action : t("meet.agent.micNeeded")} disabled={!track} onClick={() => enabled ? stop() : void start()}><Assistant size={22}/></button>
    {(enabled || problem || submitted) && <div className="mc-agent-status">
      {enabled && <span role="status">{waiting ? t("meet.agent.awaiting", { name }) : phase === "transcribing" ? t("workspace.voice.transcribing") :
        name && phase === "listening" ? t("meet.agent.listening", { name }) : t("meet.agent.starting")}</span>}
      {problem && <span role="alert">{problem}</span>}
      {submitted && <a href="#/chat/agent" target="_blank" rel="noopener noreferrer">{t("meet.agent.privateReply")}</a>}
    </div>}
  </div>;
}
