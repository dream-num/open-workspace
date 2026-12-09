import { useEffect, useState } from "react";
import { chatRoute } from "@open-workspace/chat-contracts";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { AgentFace } from "@open-workspace/core/agent-face";
import "./company-agents.css";

interface AgentSpace { conversation: string; space: string; address: string; name: string; face: AgentFace }

export default function CompanyAgents() {
  const t = useT();
  const scope = sessionScope(useSession());
  const [list, setList] = useState<{ scope: string; spaces: AgentSpace[] }>();
  useEffect(() => {
    if (!scope) return;
    let version = 0;
    const load = () => {
      const request = ++version;
      void callCapability<{ spaces: AgentSpace[] }>("chat.agent.home").then(({ spaces }) => {
        if (version === request) setList({ scope, spaces });
      }, () => { if (version === request) setList(undefined); });
    };
    load();
    window.addEventListener("focus", load);
    return () => { ++version; window.removeEventListener("focus", load); };
  }, [scope]);
  if (!list || list.scope !== scope || !list.spaces.length) return null;
  return <nav className="ch-company-agents" aria-label={t("chat.spaceQuestion.home")}>
    <strong>{t("chat.spaceQuestion.home")}</strong>
    {list.spaces.map(agent => <a key={agent.address} href={"#" + chatRoute({ conversation: agent.conversation, ask: agent.address })}>
      <span aria-hidden><AgentAvatar agentId={agent.address} agentName={agent.name} face={agent.face} size={28} owner={{ kind: "organization" }}/></span>
      <span>{agent.name} · {agent.space}</span>
    </a>)}
  </nav>;
}
