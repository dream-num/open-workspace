import type { AppMarkProps, IdentityProps } from "@open-workspace/client-core/apps";
import { AgentFaceView } from "./face";
import { useAgent } from "./agent-store";

export function PersonalIdentity({ children }: IdentityProps) {
  const { agent } = useAgent();
  return children(agent && { id: agent.id, name: agent.name, active: agent.state === "active" });
}

export function PersonalAgentMark({ size, state }: AppMarkProps) {
  const { agent } = useAgent();
  return agent && <AgentFaceView face={agent.face} seed={agent.id} size={size} state={state} still={agent.state === "suspended"} label={agent.label}/>;
}
