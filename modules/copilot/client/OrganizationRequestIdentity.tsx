import type { RequestIdentityProps } from "@open-workspace/client-core/apps";
import { UserText } from "@open-workspace/client-core/text";
import { AgentFaceView } from "./face";

export default function OrganizationRequestIdentity({ request, children }: RequestIdentityProps) {
  const { id, name, face } = request.asker;
  if (!face) return children(request);
  return children(request, <>
    <AgentFaceView face={face} seed={id} label={name} size={32} state={request.state === "waiting" ? "waiting" : "idle"}/><UserText>{name}</UserText>
  </>);
}
