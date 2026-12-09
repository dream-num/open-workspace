import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import type { RequestIdentityProps } from "@open-workspace/client-core/apps";
import { UserText } from "@open-workspace/client-core/text";

export default function OrganizationRequestIdentity({ request, children }: RequestIdentityProps) {
  const { id, name, face } = request.asker;
  if (!face) return children(request);
  return children(request, <>
    <AgentAvatar agentId={id} agentName={name} face={face} size={32} state={request.state === "waiting" ? "waiting" : "idle"} owner={{ kind: "organization" }}/><UserText>{name}</UserText>
  </>);
}
