import { managedSkip, type ManagedMessage, type ManagedSkip } from "@open-workspace/core/space-agent";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DelegationPolicy } from "@open-workspace/server-core/agent-delegations";
import type { Events } from "@open-workspace/server-core/events";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { asksSomething } from "./answers.ts";
import { systemContext } from "./projection.ts";
import type { ChatRepository, StoredSpaceAgent } from "./repository.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";
import type { SpaceAgents } from "./space-agent.ts";

/*
 * Managed mode's wake (CA2; AGH-202, AGH-212, AGH-032, AGH-306; docs/design/agent-host.md, section 10). A member's
 * message in a space whose agent is in managed mode, with answering turned on, wakes it without a mention only where
 * the rules let it, before any model is asked (`managedSkip`): a person wrote it, it is no edit or notice, it mentions
 * neither the agent nor anyone else, nobody answered it, the agent has not replied unprompted in its thread since a
 * person wrote, the space is within its limits, and it asks something. Each message wakes at most one task, which waits
 * for people to answer first (two minutes by default) and asks the rules again when it is due. Past a limit the agent
 * stays quiet and its appointer and the managers are told once in the hour.
 */

export const MANAGED_TASK = "chat.agent.managed";
export interface ManagedTask { conversation: string; message: string }

export interface ManagedDeps {
  chat: Pick<Chat, "message" | "rolesOf">;
  repository: ChatRepository;
  settings: Pick<ChatSettings, "agents">;
  agents: Pick<SpaceAgents, "wakeFor" | "managers">;
  /** Queues the task that waits for people to answer first; the same key queues it once. */
  schedule(task: ManagedTask, runAfter: number, key: string, cause: EventEnvelope): Promise<void>;
  events?: Pick<Events, "publish">;
  notifications?: Pick<Notifications, "notify">;
  delegationPolicy?: () => DelegationPolicy | undefined;
  log?(error: unknown): void;
  now?: () => number;
}

const appointed = (record: StoredSpaceAgent | undefined): record is StoredSpaceAgent & Required<Pick<StoredSpaceAgent, "agent" | "delegation" | "appointedBy">> =>
  Boolean(record?.delegation && record.agent && record.appointedBy);

export function managedWake(deps: ManagedDeps) {
  const { repository } = deps;
  const now = deps.now ?? Date.now;

  /** What the rules say of a message now: why it wakes nothing, or `undefined` when it may wake the agent. */
  async function decide(workspace: string, conversation: string, message: string): Promise<ManagedSkip | "question" | "gone" | undefined> {
    const record = await repository.spaceAgent(workspace, conversation);
    if (!appointed(record) || (!record.duties.includes("answering") && !record.duties.includes("housekeeping"))) return "mode";
    if ((await deps.delegationPolicy?.()?.space?.(workspace, record.appointedBy))?.managedMode === false) return "mode";
    const space = await repository.conversation(workspace, conversation);
    const stored = await repository.message(workspace, message);
    if (!space || space.deletedAt || space.kind !== "space" || !stored || stored.conversation !== conversation || stored.removedAt) return "gone";
    const limits = await deps.settings.agents(workspace);
    const facts: ManagedMessage = {
      author: stored.app ? (stored.app.personalFace || stored.app.organizationAgent ? "agent" : "app") : "person",
      ...(space.encrypted ? { encrypted: true } : {}), ...(stored.notice ? { notice: true } : {}), ...(stored.editedAt ? { edited: true } : {}),
    };
    // A message an agent or an app wrote is never read for the rules: it starts nothing (AGH-027).
    if (facts.author === "person" && !facts.notice && !facts.encrypted) {
      const reader = record.agent.person ?? record.appointedBy;
      const role = (await deps.chat.rolesOf(workspace, [reader])).get(reader);
      if (!role) return "mode";
      const context: ExecutionContext = { workspace, role, actor: { id: reader, name: reader, kind: "person" }, scopes: ["read"], channel: "automation", requestId: `managed-${message}` };
      const shown = await deps.chat.message(context, { conversation, message }).catch(() => undefined);
      if (!shown) return "gone";
      facts.mentionsAgent = shown.mentions.some((mention) => mention.ref.kind === "agent" && mention.ref.id === record.agent.id);
      facts.addressed = shown.everyone || shown.mentions.some((mention) => mention.ref.kind !== "agent");
      const thread = stored.thread || stored.id;
      const replies = (await repository.timeline(workspace, conversation, { thread, from: 0, limit: 200, order: "asc" })).filter((entry) => !entry.removedAt && !entry.notice);
      // Answered: a person other than its author wrote in its thread after it. Inside a thread people talk to each
      // other (AGH-212): a reply there is left to them where the thread is someone else's, or anyone else wrote in it.
      const root = stored.thread ? await repository.message(workspace, stored.thread) : undefined;
      facts.answered = stored.thread
        ? !root || root.sender !== stored.sender || Boolean(root.app) || replies.some((entry) => !entry.app && entry.sender !== stored.sender)
        : replies.some((entry) => entry.position > stored.position && !entry.app && entry.sender !== stored.sender);
      const lastPerson = Math.max(stored.position, ...replies.filter((entry) => !entry.app).map((entry) => entry.position));
      facts.repliesInThread = replies.filter((entry) => entry.app && entry.sender === record.agent.id && entry.position > lastPerson).length;
      const given = (await repository.unprompted(workspace, conversation, now() - 86_400_000)).map((entry) => entry.at);
      const skip = managedSkip(record, facts, given, now(), limits);
      if (skip) return skip;
      return asksSomething(shown.text) ? undefined : "question";
    }
    return managedSkip(record, facts, [], now(), limits) ?? "author";
  }

  /** A message was posted: a task is queued for it where the rules may let it wake the agent. */
  async function created(event: EventEnvelope) {
    // Hard invariant (AGH-027, HAT-15, CHAT-105): a message posted by any agent or app never wakes a space agent.
    if (event.actorkind !== undefined && event.actorkind !== "person") return;
    const { conversation, message } = event.data as { conversation: string; message: string };
    const skip = await decide(event.workspace, conversation, message);
    if (skip === "hour" || skip === "day") await limited(event.workspace, conversation, skip);
    if (skip) return;
    const { waitSeconds } = await deps.settings.agents(event.workspace);
    await deps.schedule({ conversation, message }, now() + waitSeconds * 1000, `chat-managed:${event.workspace}:${message}`, event);
  }

  /**
   * Counts what the agent posted unprompted and reserves a place for this message in one serialized step (AGH-032):
   * inside the organization's transaction, which takes turns with every other of the organization on each store, so
   * that tasks due at once cannot all pass the count. The place is the asked message's own row, which the answer
   * keeps; a wake that posts nothing gives it back.
   */
  async function reserve(workspace: string, task: ManagedTask): Promise<"hour" | "day" | "thread" | "answered" | undefined> {
    const limits = await deps.settings.agents(workspace);
    return repository.atomically(workspace, async (store) => {
      const stored = await store.message(workspace, task.message);
      if (!stored) return "answered";
      const thread = stored.thread || stored.id;
      const at = now();
      const given = await store.unprompted(workspace, task.conversation, at - 86_400_000);
      // Woken for this message already: that wake answers it.
      if (given.some((entry) => entry.message === task.message)) return "answered";
      if (given.filter((entry) => entry.at >= at - 3_600_000).length >= limits.perHour) return "hour";
      if (given.length >= limits.perDay) return "day";
      const [lastPerson] = (await store.timeline(workspace, task.conversation, { thread, from: 0, limit: 50, order: "desc" }))
        .filter((entry) => !entry.app && !entry.notice && !entry.removedAt);
      const since = Math.max(stored.sentAt, lastPerson?.sentAt ?? 0);
      if (given.filter((entry) => entry.thread === thread && entry.at >= since).length >= limits.perThread) return "thread";
      await store.putUnprompted({ workspace, conversation: task.conversation, message: task.message, thread, at });
      return undefined;
    });
  }

  /** The wait is over: the rules are asked again, and the agent is woken, or the space's people are told why not. */
  async function due(workspace: string, task: ManagedTask, cause: Pick<EventEnvelope, "id" | "correlationid">) {
    const skip = await decide(workspace, task.conversation, task.message) ?? await reserve(workspace, task);
    if (skip === "hour" || skip === "day") await limited(workspace, task.conversation, skip);
    if (skip) return { woken: false, skip };
    let woken = false;
    try {
      woken = await deps.agents.wakeFor(workspace, task.conversation, task.message, cause);
    } catch (error) {
      if (isWorkspaceError(error) && error.code === "rate_limited") {
        await limited(workspace, task.conversation, "budget");
        return { woken: false, skip: "budget" as const };
      }
      throw error;
    } finally {
      if (!woken) await repository.releaseUnprompted(workspace, task.message).catch((error) => deps.log?.(error));
    }
    return { woken };
  }

  /** Past a limit the agent stays quiet, emits `chat.agent.limited`, and tells its appointer and managers once in the window (AGH-032, HAT-18). */
  async function limited(workspace: string, conversation: string, skip: "hour" | "day" | "budget") {
    const record = await repository.spaceAgent(workspace, conversation);
    if (!appointed(record)) return;
    await deps.events?.publish(systemContext(workspace), "chat.agent.limited", { conversation, agent: record.agent.id, reason: skip }, { subject: conversation })
      .catch((error) => deps.log?.(error));
    if (!deps.notifications) return;
    const recipients = [...new Set([record.appointedBy, ...await deps.agents.managers(workspace, conversation)])];
    const window = Math.floor(now() / (skip === "day" ? 86_400_000 : 3_600_000));
    await deps.notifications.notify(systemContext(workspace), {
      recipients, app: "chat", category: "agent", key: `chat-agent-limit:${conversation}:${skip}:${window}`, title: { id: "chat.agentLimit.title" },
      body: { id: "chat.agentLimit.body" }, link: `/#${conversationRoute(conversation)}`, resource: { type: "chat.conversation", id: conversation },
    }).catch((error) => deps.log?.(error));
  }

  return { created, due, decide };
}
