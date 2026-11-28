import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { SetupStepProps } from "@open-workspace/client-core/setup";
import { setupCapabilities } from "@open-workspace/core/setup";
import { useAgent } from "./agent-store";
import { AgentFaceView } from "./face";
import "./copilot.css";

export default function SetupAgent({ step, done, later }: SetupStepProps) {
  const t = useT();
  const { agent, error } = useAgent();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");

  async function keep() {
    setSaving(true);
    setFailure("");
    try {
      await callCapability(setupCapabilities.finishAgent.id, {});
      done();
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason));
      setSaving(false);
    }
  }

  return <section className="setup-step">
    <h1>{t("copilot.setup.agent.title")}</h1>
    <p className="setup-lead">{t("copilot.setup.agent.description")}</p>
    {agent && <>
      <AgentFaceView face={agent.face} seed={agent.id} size={96} label={agent.label} still={agent.state === "suspended"}/>
      <h2>{agent.name}</h2>
      <p className="setup-note">{t("copilot.setup.agent.character", { persona: t(`copilot.persona.${agent.persona}`) })}</p>
    </>}
    {!agent && !error && <p role="status">{t("copilot.loading")}</p>}
    {step.waitingFor.length > 0 && <p className="setup-note">{t("copilot.setup.agent.waiting")}</p>}
    {(error || failure) && <p className="setup-error" role="alert">{error || failure}</p>}
    <div className="setup-actions">
      {later && <button type="button" onClick={later} disabled={saving}>{t("workspace.setup.later")}</button>}
      <button type="button" className="primary" onClick={() => void keep()} disabled={!agent || saving}>{t("copilot.setup.agent.keep")}</button>
    </div>
  </section>;
}
