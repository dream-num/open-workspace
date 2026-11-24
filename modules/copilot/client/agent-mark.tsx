import { Assistant } from "@open-workspace/client-core/ui/icons";
import { AgentFaceView } from "./face";
import { useAgent } from "./agent-store";

/*
 * The Agent entry's mark in the launcher (WAT-19): its person's agent's face, still, as decision 0061 has it where the
 * face is small; Copilot's mark until the agent is read.
 */
export function AgentLauncherMark({ size }: { size: number }) {
  const { agent } = useAgent();
  if (!agent) return <Assistant size={size}/>;
  return <AgentFaceView face={agent.face} seed={agent.id} size={size} still label={agent.label}/>;
}
