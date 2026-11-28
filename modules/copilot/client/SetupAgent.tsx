import { useState } from "react";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { SetupStepProps } from "@open-workspace/client-core/setup";
import { setupCapabilities } from "@open-workspace/core/setup";
import type { AgentFace } from "@open-workspace/copilot-contracts";
import { FirstIdentityConversation } from "./FirstIdentityConversation";
import { SetupModelConsent } from "./SetupModelConsent";
import { FaceControls } from "./FaceControls";
import { changeAgent, loadAgent, useAgent } from "./agent-store";
import { AgentFaceView } from "./face";
import { SetupPreferences } from "./SetupPreferences";
import "./copilot.css";

export default function SetupAgent({ step, done, later }: SetupStepProps) {
  const t = useT();
  const { agent, error } = useAgent();
  const [draft, setDraft] = useState<{ face: AgentFace; version: number }>();
  const [thinking, setThinking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");

  const face = draft?.face ?? agent?.face;
  const changed = draft && agent && (draft.face.shape !== agent.face.shape || draft.face.color !== agent.face.color || draft.face.eyes !== agent.face.eyes);

  async function keep(saveFace: boolean) {
    setSaving(true);
    setFailure("");
    try {
      if (saveFace && changed) await changeAgent({ face: draft.face }, draft.version);
      await callCapability(setupCapabilities.finishAgent.id, {});
      done();
    } catch (reason) {
      if (reason instanceof CapabilityRefusal && reason.code === "conflict") {
        setDraft(undefined);
        await loadAgent(true);
      }
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  }

  return <section className="setup-step">
    <h1>{t("copilot.setup.agent.title")}</h1>
    <p className="setup-lead">{t("copilot.setup.agent.description")}</p>
    {agent && face && <>
      <h2>{agent.name}</h2>
      <p className="setup-note">{t("copilot.setup.agent.character", { persona: t(`copilot.persona.${agent.persona}`) })}</p>
      <div className="cp-setup-appearance">
        <AgentFaceView face={face} seed={agent.id} size={96} state={thinking ? "thinking" : "idle"} label={agent.label} still={agent.state === "suspended"}/>
        <FaceControls face={face} first={agent.firstFace} onChange={face => setDraft({ face, version: draft?.version ?? agent.version })} disabled={saving || agent.state === "suspended"}/>
      </div>
      {!step.waitingFor.length && agent.state === "active" && <SetupModelConsent identity>{scope =>
        <FirstIdentityConversation key={scope} onThinking={setThinking} onSaving={setSaving} onSkip={() => keep(false)}
          onSaved={(previous, version) => setDraft(current => current?.version === previous ? { ...current, version } : current)}/>
      }</SetupModelConsent>}
    </>}
    {!agent && !error && <p role="status">{t("copilot.loading")}</p>}
    {step.waitingFor.length > 0 && <p className="setup-note">{t("copilot.setup.agent.waiting")}</p>}
    {(error || failure) && <p className="setup-error" role="alert">{error || failure}</p>}
    {agent && <SetupPreferences key={agent.id} agentId={agent.id}/>}
    <div className="setup-actions">
      {later && <button type="button" onClick={later} disabled={saving}>{t("workspace.setup.later")}</button>}
      <button type="button" onClick={() => void keep(false)} disabled={saving}>{t(changed ? "copilot.setup.agent.skipChanges" : "copilot.setup.intro.skip")}</button>
      <button type="button" className="primary" onClick={() => void keep(true)} disabled={!agent || saving}>{t("copilot.setup.agent.keep")}</button>
    </div>
  </section>;
}
