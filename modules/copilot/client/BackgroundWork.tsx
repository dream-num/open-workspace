import { useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { ProgressActivity, StopCircle } from "@open-workspace/client-core/ui/icons";
import { AGENT_PAGE } from "@open-workspace/copilot-contracts";
import { useWorkStatus } from "./work-store";

/*
 * What the agent is doing on its own, shown above the conversation (WSA-003, WAT-02): the person sees the background
 * work while they talk to the same agent, opens its page, or stops it there. Nothing is shown while it does nothing.
 */
export function BackgroundWork() {
  return <WorkSummary {...useWorkStatus()}/>;
}

export function WorkSummary({ status, load, href = AGENT_PAGE }: ReturnType<typeof useWorkStatus> & { href?: string }) {
  const t = useT();
  const [stopping, setStopping] = useState(false);
  if (!status || !status.current.length) return null;
  const stop = async () => {
    setStopping(true);
    try { await callCapability("copilot.agent.stop"); } finally { setStopping(false); await load(); }
  };
  return <div className="ag-background" role="status">
    <ProgressActivity size={18} className="cp-spin"/>
    <a className="ag-background-text" href={href}>
      {t("copilot.work.background", { name: status.agent.name, work: status.current[0].prompt })}
    </a>
    <button type="button" className="cp-icon" aria-label={t("copilot.work.stop")} title={t("copilot.work.stop")} disabled={stopping} onClick={stop}><StopCircle size={20}/></button>
  </div>;
}
