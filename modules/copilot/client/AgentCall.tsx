import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { deviceRecognizers, listen, type ListeningSession } from "@open-workspace/client-core/voice";
import { COPILOT_VOICE_USE } from "@open-workspace/copilot-contracts";
import type { VoiceState } from "@open-workspace/core/voice";
import type { CallDevice } from "./AgentCallHeader";
import { usePrivateThread } from "./private-thread";
import { followCallAnswers, read, readCallOpening, stopReading, useReading } from "./speech";

type CallProps = { id: string; session: string; name: string; device: CallDevice };

/** Two tabs accepting the same invitation share its server state but must not both send microphone audio. */
export default function AgentCall(props: CallProps) {
  const t = useT(), [held, setHeld] = useState<boolean>(), [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!navigator.locks) { setHeld(true); return; }
    let here = true;
    let release: (() => void) | undefined;
    setHeld(undefined);
    void navigator.locks.request("open-workspace.agent-call." + props.id, { ifAvailable: true }, async lock => {
      if (!here) return;
      setHeld(Boolean(lock));
      if (lock) await new Promise<void>(resolve => { release = resolve; });
    }).catch(() => { if (here) setHeld(false); });
    return () => { here = false; release?.(); };
  }, [props.id, retry]);
  if (held === false) return <p role="status">{t("copilot.call.anotherTab")} <button type="button" onClick={() => setRetry(retry + 1)}>{t("copilot.call.retry")}</button></p>;
  return held ? <LiveCall {...props}/> : null;
}

function LiveCall({ id, session, name, device }: CallProps) {
  const t = useT();
  const translate = useRef(t); translate.current = t;
  const { store, ready, error, load } = usePrivateThread(session);
  const conversation = store.useConversation(), playback = useReading();
  const owner = useRef(Symbol("agent call"));
  const [muted, showMuted] = useState(device.muted), [phase, setPhase] = useState("starting");
  function setMuted(value: boolean) {
    device.muted = value;
    showMuted(value);
  }
  const [heard, setHeard] = useState(""), [draft, setDraft] = useState("");
  const [problem, setProblem] = useState("");
  const mic = useRef<ListeningSession | undefined>(undefined);
  const talking = useRef(false);
  const latest = conversation.turns.at(-1)?.run;
  const seen = useRef<Set<string> | undefined>(undefined);
  const greeting = useRef(t("copilot.call.greeting", { name }));

  useEffect(() => {
    if (!ready) return;
    const off = followCallAnswers(store.voiceOwner);
    if (!device.greeted) {
      device.greeted = true;
      void readCallOpening(id, greeting.current, owner.current);
    }
    function leave() { mic.current?.cancel(); stopReading(); }
    window.addEventListener("pagehide", leave);
    return () => { off(); leave(); window.removeEventListener("pagehide", leave); };
  }, [ready, store, id, device]);

  useEffect(() => {
    if (!ready) return;
    // Opening the call never replays old answers from the private thread.
    if (!seen.current) {
      seen.current = new Set(conversation.turns.filter(t => t.run.state === "done").map(t => t.run.id));
      return;
    }
    if (latest?.state !== "done" || seen.current.has(latest.id)) return;
    seen.current.add(latest.id);
    if (latest.answer.trim() && !talking.current) void read(latest, owner.current);
  }, [ready, latest?.id, latest?.state, latest?.answer]);

  useEffect(() => {
    if (!ready || muted) return;
    let closed = false;
    setProblem(""); setHeard(""); setPhase("starting");
    async function start() {
      try {
        const recognizers = (await deviceRecognizers(document.documentElement.lang || navigator.language)).recognizers;
        if (closed) return;
        const request = { use: COPILOT_VOICE_USE, recognizers };
        const state = await callCapability<VoiceState>("models.voice.get", request);
        if (closed) return;
        if (state.state !== "ready") throw Error(state.reason || translate.current("copilot.call.unavailable"));
        function capture() {
          if (closed) return;
          let lastSound: number | undefined, continuousSince: number | undefined;
          talking.current = false;
          mic.current = listen(request, {
            phase: setPhase, words: setHeard,
            meter(seconds, level) {
              if (closed) return;
              if (level > 0.018) {
                lastSound = seconds;
                continuousSince ??= seconds;
                if (!talking.current && seconds - continuousSince >= 0.12) {
                  talking.current = true;
                  stopReading();
                }
              } else continuousSince = undefined;
              // Call turns finish hands-free even when the regular composer waits for its button.
              if (!state.silenceSeconds && lastSound !== undefined && seconds - lastSound >= 2) mic.current?.stop();
            },
            result(text, ending, _language, limit) {
              mic.current = undefined;
              if (closed) return;
              talking.current = false;
              setHeard("");
              if (limit || (text.trim() && ending === "review")) {
                setDraft(text); setMuted(true);
              } else {
                if (text.trim()) void store.say(text, "voice");
                capture();
              }
            },
            failed(reason, text, detail) {
              mic.current = undefined;
              if (closed) return;
              talking.current = false;
              setDraft(text); setProblem(detail || translate.current(`copilot.call.error.${reason}`)); setMuted(true);
            },
          });
        }
        capture();
      } catch (error) {
        if (!closed) { setProblem(error instanceof Error ? error.message : String(error)); setMuted(true); }
      }
    }
    void start();
    return () => { closed = true; talking.current = false; mic.current?.cancel(); mic.current = undefined; };
  }, [ready, muted, store]);

  const message = playback.phase === "speaking" ? "speaking" : muted ? "muted" : phase;
  return <div className="cp-call-live">
    <p role="status">{t(`copilot.call.phase.${message}`)}</p>
    {heard && <p>{heard}</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => void load()}>{t("copilot.call.retry")}</button></p>}
    {problem && <p role="alert">{problem}</p>}
    {playback.problem && <p role="alert">{playback.reason || t("copilot.call.playbackError")}</p>}
    <button type="button" onClick={() => { stopReading(); setMuted(!muted); }}>{t(muted ? "copilot.call.unmute" : "copilot.call.mute")}</button>
    {playback.phase && <button type="button" onClick={stopReading}>{t("copilot.call.interrupt")}</button>}
    {draft && <form onSubmit={e => { e.preventDefault(); stopReading(); void store.say(draft, "voice"); setDraft(""); setMuted(false); }}>
      <label>{t("copilot.call.review")}<textarea value={draft} onChange={e => setDraft(e.target.value)}/></label>
      <button type="submit">{t("copilot.send")}</button>
    </form>}
    {latest?.state === "waiting" && <p>{t("copilot.call.approval")}</p>}
  </div>;
}
