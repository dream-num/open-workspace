import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import type { AgentView } from "@open-workspace/copilot-contracts";
import { AgentFaceView } from "./face";
import { OrganizationAgents } from "./OrganizationAgents";
import "./copilot.css";

/*
 * The organization's Workspace Agents for its administrators (WSA-041): each with its face, its name and whose agent it
 * is, its persona and whether it is active or suspended because its person is not an active member. What agents may do
 * is set under the organization's settings of Copilot, at four levels with their locks (decision 0042).
 */
export default function AdminAgents() {
  const t = useT();
  const [agents, setAgents] = useState<AgentView[]>();
  const [error, setError] = useState("");
  useEffect(() => { void callCapability<AgentView[]>("copilot.agent.list").then(setAgents, (failure) => setError(errorText(failure))); }, []);
  return <>
    <h1>{t("copilot.adminAgents.title")}</h1>
    <OrganizationAgents/>
    <p className="ad-lead">{t("copilot.adminAgents.lead")}</p>
    <p><a href="#/admin/copilot">{t("copilot.adminAgents.rules")}</a></p>
    {error && <p className="ad-error" role="alert">{error}</p>}
    {agents && !agents.length && <p>{t("copilot.adminAgents.empty")}</p>}
    {agents && agents.length > 0 && <table className="cp-admin-agents" aria-label={t("copilot.adminAgents.title")}>
      <thead><tr><th scope="col">{t("copilot.adminAgents.agent")}</th><th scope="col">{t("copilot.agent.persona")}</th><th scope="col">{t("copilot.adminAgents.state")}</th></tr></thead>
      <tbody>{agents.map((agent) => <tr key={agent.id}>
        <td><AgentFaceView face={agent.face} seed={agent.id} size={32} label={agent.label} still/> {agent.label}</td>
        <td>{t(`copilot.persona.${agent.persona}`)}</td>
        <td>{t(`copilot.adminAgents.${agent.state}`)}</td>
      </tr>)}</tbody>
    </table>}
  </>;
}
