import { appById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { Mic } from "@open-workspace/client-core/ui/icons";
import type { VoiceState } from "@open-workspace/core/voice";
import type { AgentConversation } from "@open-workspace/copilot-contracts";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import AgentCallSettings from "./AgentCallSettings";
import { Conversation } from "./Conversation";
import { usePrivateThread } from "./private-thread";

function Recorder({ session, sent }: { session: string; sent(): Promise<void> }) {
  const t = useT();
  const Capture = appById("chat")?.voiceRecorder;
  const [voice, setVoice] = useState<VoiceState>();
  const [error, setError] = useState("");
  useEffect(() => {
    let here = true;
    void callCapability<VoiceState>("models.voice.get", { use: "copilot.voice" }).then(
      state => { if (here) setVoice(state); },
      failure => { if (here) setError(failure instanceof Error ? failure.message : String(failure)); },
    );
    return () => { here = false; };
  }, [session]);
  if (!Capture) return null;
  if (voice?.state !== "ready" || voice.engine !== "server") {
    return <button type="button" className="cp-round" disabled aria-label={t("copilot.private.record")} title={error || voice?.reason || t("copilot.loading")}><Mic size={18}/></button>;
  }
  return <Suspense fallback={null}><Capture maxSeconds={voice.maxSeconds} onSend={async (clip, id) => {
    await callCapability("copilot.agent.voice.send", { id, session, audio: clip.audio, mediaType: clip.mediaType, ...(voice.language ? { language: voice.language } : {}) });
    await sent();
  }}/></Suspense>;
}

function Thread({ conversation }: { conversation: AgentConversation }) {
  const t = useT();
  const { store, ready, error, load } = usePrivateThread(conversation.session);
  if (error && !ready) return <p role="alert">{error} <button type="button" onClick={() => void load()}>{t("workspace.tryAgain")}</button></p>;
  return ready ? <Conversation wide privateThread={{ store, notices: conversation.notices, recorder: <Recorder session={conversation.session} sent={() => store.open(conversation.session)}/> }}/> : <p role="status">{t("copilot.loading")}</p>;
}

export default function PrivateConversation() {
  const t = useT();
  const [conversation, setConversation] = useState<AgentConversation>();
  const [error, setError] = useState("");
  const request = useRef(0);
  const load = useCallback(async () => {
    const current = ++request.current;
    try {
      const view = await callCapability<AgentConversation>("copilot.agent.conversation.get");
      if (current === request.current) { setConversation(view); setError(""); }
    } catch (failure) {
      if (current === request.current) { setConversation(undefined); setError(failure instanceof Error ? failure.message : String(failure)); }
    }
  }, []);
  useEffect(() => { void load(); return () => { ++request.current; }; }, [load]);
  useLiveEvents(["copilot.agent.conversation.changed", "copilot.session.removed"], event => {
    if (event.type === "copilot.session.removed") {
      if (event.subject !== conversation?.session) return;
      setConversation(undefined);
    }
    void load();
  }, () => void load());
  return <section className="cp-agent-thread" aria-label={t("copilot.agent.title")}>
    <header className="cp-agent-heading"><h1>{t("copilot.agent.title")}</h1>{conversation && <AgentCallSettings/>}</header>
    {conversation ? <Thread key={conversation.session} conversation={conversation}/>
      : error ? <p role="alert">{error} <button type="button" onClick={() => void load()}>{t("workspace.tryAgain")}</button></p> : <p role="status">{t("copilot.loading")}</p>}
  </section>;
}
