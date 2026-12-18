import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import { sharedSpaceReader } from "@open-workspace/server-core/knowledge-query";
import type { StoredSpaceAgent } from "./repository.ts";
import type { Chat } from "./service.ts";

// Only a reader issued inside Chat can use shared history. A service id alone confers no access.
const readers = new WeakMap<ExecutionContext, { conversation: string; delegation: string; service: string; workspace: string }>();

export function spaceReaderDelegation(context: ExecutionContext, conversation: string) {
  const held = readers.get(context);
  if (!held || context.actor.kind !== "service" || context.actor.id !== held.service || held.workspace !== context.workspace || held.conversation !== conversation) return undefined;
  return held.delegation;
}

export async function agentReader(chat: Pick<Chat, "rolesOf">, workspace: string, record: StoredSpaceAgent, localization?: ExecutionContext["localization"]): Promise<ExecutionContext | undefined> {
  if (!record.agent || !record.delegation || !record.appointedBy || record.workspace !== workspace) return undefined;
  const base = { workspace, channel: "automation" as const, requestId: randomUUID(), ...(localization && { localization }) };
  if (record.agent.kind !== "personal") {
    const { id, name } = record.agent;
    const reader = sharedSpaceReader(withAppointment({ ...base, actor: { id, name, kind: "service" }, scopes: ["read"] },
      { id: record.delegation, place: { type: "chat.conversation", id: record.conversation } }));
    readers.set(reader, { conversation: record.conversation, delegation: record.delegation, service: id, workspace });
    return reader;
  }
  const user = record.agent.person ?? record.appointedBy;
  const role = (await chat.rolesOf(workspace, [user])).get(user);
  return role ? { ...base, role, actor: { id: user, name: user, kind: "person" }, scopes: ["read"] } : undefined;
}
