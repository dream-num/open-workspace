import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { conversationChanged, type AgentCallInvitation, type AgentConversation } from "@open-workspace/copilot-contracts";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PersonalAgentMark } from "./agent-mark";
import { useAgent } from "./agent-store";
import "./agent-call.css";

const ActiveCall = lazy(() => import("./AgentCall"));
const changed = [conversationChanged];

// Navigation can remount the header. Only the tab where the person accepted may reopen its microphone.
export interface CallDevice {
  muted: boolean;
  greeted: boolean;
}
let consent: { scope: string; invitation: string; device: CallDevice } | undefined;
const acceptedHere = (scope: string, invitation: string) => ({ scope, invitation, device: { muted: false, greeted: false } });

function incomingTone() {
  if (!window.AudioContext) return;
  const audio = new AudioContext();
  const ring = () => {
    if (audio.state !== "running") return;
    for (const offset of [0, 0.35]) {
      const start = audio.currentTime + offset;
      const note = audio.createOscillator(), volume = audio.createGain();
      note.frequency.value = 440;
      volume.gain.setValueAtTime(0, start);
      volume.gain.linearRampToValueAtTime(0.06, start + 0.025);
      volume.gain.linearRampToValueAtTime(0, start + 0.18);
      note.connect(volume).connect(audio.destination);
      note.start(start);
      note.stop(start + 0.2);
    }
  };
  void audio.resume().then(ring, () => undefined);
  const timer = setInterval(ring, 3000);
  return () => { clearInterval(timer); void audio.close().catch(() => undefined); };
}

function ScopedHeader({ scope }: { scope: string }) {
  const t = useT();
  const { agent } = useAgent();
  const [call, setCall] = useState<AgentCallInvitation>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const [paused, setPaused] = useState(false);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++version.current;
    try {
      const data = await callCapability<AgentConversation>("copilot.agent.conversation.get", { includeNotices: false });
      if (token === version.current) {
        if (consent?.scope === scope && (data.invitation?.id !== consent.invitation || data.invitation.state !== "accepted")) consent = undefined;
        setCall(data.invitation);
      }
    } catch {
      if (token === version.current) {
        if (consent?.scope === scope) consent = undefined;
        setCall(undefined);
      }
    }
  }, [scope]);
  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { version.current++; window.removeEventListener("focus", refresh); };
  }, [refresh]);
  useLiveEvents(changed, () => void refresh(), () => void refresh());
  const ringing = call?.state === "ringing" && call.expiresAt > Date.now();
  useEffect(() => {
    if (!ringing || !call) return;
    const expiry = setTimeout(() => void refresh(), Math.max(0, call.expiresAt - Date.now()) + 50);
    const stop = incomingTone();
    return () => { clearTimeout(expiry); stop?.(); };
  }, [ringing, call?.id, call?.expiresAt, refresh]);
  if (!call || !(ringing || call.state === "accepted")) return null;
  const respond = async (decision: "accept" | "decline" | "end") => {
    if (busy) return;
    setBusy(true);
    setProblem("");
    if (decision === "end") { consent = undefined; setPaused(true); }
    try {
      const answer = await callCapability<AgentCallInvitation>("copilot.agent.call.respond", { id: call.id, decision });
      version.current++;
      if (decision === "accept" && answer.state === "accepted") { consent = acceptedHere(scope, answer.id); setPaused(false); }
      setCall(answer);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      void refresh();
    } finally { setBusy(false); }
  };
  const device = !paused && consent?.scope === scope && consent.invitation === call.id ? consent.device : undefined;
  return <aside className="cp-call" role={ringing ? "alertdialog" : "region"} aria-label={t("copilot.call.title")}>
    <PersonalAgentMark size={32} state={ringing ? "waiting" : "idle"}/>
    <strong>{agent ? (ringing ? t("copilot.call.incomingNamed", { name: agent.name }) : agent.name) : t(ringing ? "copilot.call.incoming" : "copilot.call.title")}</strong>
    {ringing ? <>
      <p>{t("copilot.call.consent")}</p>
      <button type="button" disabled={busy} onClick={() => void respond("accept")}>{t("copilot.call.accept")}</button>
      <button type="button" disabled={busy} onClick={() => void respond("decline")}>{t("copilot.call.decline")}</button>
    </> : <>
      {device
        ? agent && <Suspense fallback={<LoadingBar/>}><ActiveCall key={call.id} id={call.id} session={call.session} name={agent.name} device={device}/></Suspense>
        : <button type="button" disabled={busy} onClick={() => { consent = acceptedHere(scope, call.id); setPaused(false); setCall({ ...call }); }}>{t("copilot.call.resume")}</button>}
      <a href="#/chat/agent">{t("copilot.call.chat")}</a>
      <button type="button" disabled={busy} onClick={() => void respond("end")}>{t("copilot.call.end")}</button>
    </>}
    {problem && <p role="alert">{problem}</p>}
  </aside>;
}

export default function AgentCallHeader() {
  const who = useSession(), scope = sessionScope(who);
  if (who !== undefined && consent && consent.scope !== scope) consent = undefined;
  return scope ? <ScopedHeader key={scope} scope={scope}/> : null;
}
