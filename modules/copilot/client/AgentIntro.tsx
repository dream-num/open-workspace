import { useT } from "@open-workspace/client-core/i18n";
import { AgentFaceView } from "./face";
import { faceState, useAgent } from "./agent-store";
import { conversationStore, running } from "./store";

/*
 * The agent where the person talks to it (WSA-001, WAT-01): its living face and "Mochi · Ada's agent" above the
 * greeting, and, in the panel's header, a small face whose state follows the run the conversation is in (decision 0061).
 */

export function AgentIntro() {
  const t = useT();
  const { agent } = useAgent();
  if (!agent) return null;
  return <div className="cp-agent-intro">
    <AgentFaceView face={agent.face} seed={agent.id} size={48} mood="happy" label={agent.label} still={agent.state === "suspended"}/>
    <p className="cp-agent-label">{agent.label}</p>
    {agent.state === "suspended" && <p className="cp-error" role="alert">{t("copilot.agent.suspended")}</p>}
  </div>;
}

export function AgentMark({ store = conversationStore, size = 24 }: { store?: typeof conversationStore; size?: number }) {
  const { agent } = useAgent();
  const conversation = store.useConversation();
  if (!agent) return null;
  const turn = running(conversation) ?? conversation.turns.at(-1);
  const state = faceState(turn?.run, Boolean(turn?.run.answer));
  return <AgentFaceView face={agent.face} seed={agent.id} size={size} state={state} label={agent.label} still={agent.state === "suspended"}/>;
}
