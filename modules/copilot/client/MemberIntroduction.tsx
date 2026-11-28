import { AgentIntro } from "./AgentIntro";
import { useAvailability } from "./availability";
import "./copilot.css";

/** With no model, the ordinary welcome and its invitation continue without an agent. */
export default function MemberIntroduction() {
  const reason = useAvailability();
  return reason === null ? <AgentIntro/> : null;
}
