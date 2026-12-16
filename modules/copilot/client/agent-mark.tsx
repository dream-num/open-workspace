import { useLayoutEffect, useSyncExternalStore } from "react";
import { closePanel, useOpenPanel } from "@open-workspace/client-core/panels";
import type { AppMarkProps, IdentityProps, RequestIdentityProps } from "@open-workspace/client-core/apps";
import { UserText } from "@open-workspace/client-core/text";
import { AgentFaceView } from "./face";
import { useAgent } from "./agent-store";

export function PersonalIdentity({ children }: IdentityProps) {
  const { agent } = useAgent();
  return children(agent && { id: agent.id, name: agent.name, active: agent.state === "active" });
}

function watchRoute(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

function onAgentPage() {
  const path = location.hash.split("?")[0];
  return path === "#/chat/agent" || path === "#/copilot" || path.startsWith("#/copilot/");
}

/** The shell wraps both the header button and its open panel in this identity. */
export function PanelIdentity(props: IdentityProps) {
  const agentPage = useSyncExternalStore(watchRoute, onAgentPage);
  const panel = useOpenPanel();
  useLayoutEffect(() => {
    if (agentPage && panel === "copilot") closePanel();
  }, [agentPage, panel]);
  return agentPage ? null : <PersonalIdentity {...props}/>;
}

export function PersonalAgentMark({ size, state, menu }: AppMarkProps) {
  const { agent } = useAgent();
  return agent && <AgentFaceView face={agent.face} seed={agent.id} size={size} state={state} menu={menu} still={agent.state === "suspended"} label={agent.label}/>;
}

export function PersonalRequestIdentity({ request, children }: RequestIdentityProps) {
  return <PersonalIdentity>{agent => {
    if (!agent || !request.app || request.app.client !== `agent:${agent.id}`) return children(request);
    return children({ ...request, app: { ...request.app, name: agent.name } }, <>
      <PersonalAgentMark size={32} state={request.state === "waiting" ? "waiting" : "idle"}/><UserText>{agent.name}</UserText>
    </>);
  }}</PersonalIdentity>;
}
