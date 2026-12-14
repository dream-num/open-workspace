import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import { sharedSpaceReader } from "@open-workspace/server-core/knowledge-query";
import { spaceAgentId } from "@open-workspace/server-core/space-agents";
import type { StoredSpaceAgent } from "./repository.ts";
import type { Chat } from "./service.ts";

// Only a reader issued inside Chat can use shared history. A service id alone confers no access.
const readers = new WeakMap<ExecutionContext, string>();

export function spaceReaderDelegation(context: ExecutionContext, conversation: string) {
  if (context.actor.kind !== "service" || context.actor.id !== spaceAgentId(context.workspace, conversation)) return undefined;
  return readers.get(context);
}

export async function agentReader(chat: Pick<Chat, "rolesOf">, workspace: string, record: StoredSpaceAgent, localization?: ExecutionContext["localization"]): Promise<ExecutionContext | undefined> {
  if (!record.agent || !record.delegation || !record.appointedBy || record.workspace !== workspace) return undefined;
  const base = { workspace, channel: "automation" as const, requestId: randomUUID(), ...(localization && { localization }) };
  if (record.agent.kind === "space") {
    const { id, name } = record.agent;
    const reader = sharedSpaceReader(withAppointment({ ...base, actor: { id, name, kind: "service" }, scopes: ["read"] },
      { id: record.delegation, place: { type: "chat.conversation", id: record.conversation } }));
    readers.set(reader, record.delegation);
    return reader;
  }
  const user = record.agent.person ?? record.appointedBy;
  const role = (await chat.rolesOf(workspace, [user])).get(user);
  return role ? { ...base, role, actor: { id: user, name: user, kind: "person" }, scopes: ["read"] } : undefined;
}
