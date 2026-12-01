import type { NotificationView } from "@open-workspace/core/notification";
import { REQUEST_RESOURCE } from "@open-workspace/core/request";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { Requests } from "@open-workspace/server-core/requests";
import type { StoredNotification } from "./repository.ts";

type Sender = NonNullable<NotificationView["personalAgent"]>;

/** A request that reached the person their own agent acts for. A human decision on it has a different sender. */
function asking(entry: StoredNotification) {
  return entry.app === "requests" && entry.category === "request" && entry.title.id === "notifications.request.asked"
    && entry.actor?.id === entry.user && entry.resource?.type === REQUEST_RESOURCE && entry.key.startsWith(`request:${entry.resource.id}:stage:`);
}

function stateOf(entry: StoredNotification): Sender["state"] | undefined {
  if (asking(entry)) return "waiting";
  if (entry.actor) return;
  if (entry.app === "todos" && entry.category === "assignment" && entry.title.id === "todos.notify.draft"
    && entry.resource?.type === "todos.item" && entry.key.startsWith(`todos:${entry.resource.id}:draft:`)) return "waiting";
  if (entry.app !== "copilot") return;
  if (entry.category === "reminder" && entry.title.id.startsWith("copilot.notify.failure.") && entry.key.startsWith("copilot.failure:")) return "blocked";
  if (entry.category === "message" && entry.title.id.startsWith("copilot.notify.conversation.")
    && entry.key.startsWith(`copilot.private:${entry.user}:`) && entry.link === "/#/chat/agent") {
    return entry.title.id === "copilot.notify.conversation.work" ? "done" : "waiting";
  }
}

/** All rows belong to the same inbox. Read its agent once, and resolve older approval senders in one batch. */
export async function personalSenders(entries: StoredNotification[], identity?: InsideAgentFeed["identity"], requests?: Pick<Requests, "fromPersonalAgent">) {
  const senders = new Map<string, Sender>();
  const candidates = entries.flatMap(entry => {
    const state = stateOf(entry);
    return state ? [{ entry, state }] : [];
  });
  if (!candidates.length || !identity) return senders;
  const { workspace, user } = candidates[0].entry;
  const agent = await identity(workspace, user);
  if (!agent) return senders;
  const legacy = candidates.flatMap(({ entry }) => asking(entry) && entry.title.params?.client === undefined ? [entry.resource!.id] : []);
  const owned = new Set(legacy.length && requests ? await requests.fromPersonalAgent(workspace, user, agent.id, [...new Set(legacy)]) : []);
  for (const { entry, state } of candidates) {
    if (asking(entry)) {
      const client = entry.title.params?.client;
      if (client === undefined ? !owned.has(entry.resource!.id) : client !== `agent:${agent.id}`) continue;
    }
    senders.set(entry.id, { id: agent.id, name: agent.name, ...(agent.face && { face: agent.face }), state });
  }
  return senders;
}
