import { randomUUID } from "node:crypto";
import type { NotificationReason } from "@open-workspace/chat-contracts";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "@open-workspace/server-core/events";
import type { ProviderEvent } from "./provider.ts";
import type { ChatRepository, StoredConversation, StoredMessage } from "./repository.ts";
import { notificationReason } from "./rules.ts";

/*
 * What the provider tells of a room becomes the workspace's: the index of messages, reactions and removals, who
 * follows a thread, who is notified, and the events of each (CHAT-030 to CHAT-032, EVT-01). Two ways lead here: the
 * service, right after it sent something, and the stream of the provider's events (consumer.ts), which also brings
 * what arrived another way or what a crash left between the provider and the database. Each event is handled once
 * whichever comes first: the index keeps the provider's event id, and both run inside a transaction (CAT-05).
 */

export interface ProjectionDeps {
  events?: Events;
  /** Whether a person of the organization is still in it, with their role: someone who left is told nothing. Read before the transaction (rolesBefore). */
  roles(workspace: string, users: string[]): Promise<Map<string, string>>;
  now(): number;
}

/**
 * The organization roles of the active members of these conversations, read before a transaction begins: the stores
 * of other modules, the organization's among them, take no part in Chat's transactions. The projection asks the
 * answer for who is told.
 */
export async function rolesBefore(repository: ChatRepository, roles: ProjectionDeps["roles"], workspace: string, conversations: string[]): Promise<ProjectionDeps["roles"]> {
  const users = new Set<string>();
  for (const id of new Set(conversations)) for (const member of await repository.members(workspace, id)) if (member.state === "active") users.add(member.user);
  const known = users.size ? await roles(workspace, [...users]) : new Map<string, string>();
  return async (_workspace, asked) => new Map(asked.filter((user) => known.has(user)).map((user) => [user, known.get(user)!]));
}

/** The context events are published under when no request caused them: the workspace itself. */
export const systemContext = (workspace: string, causation?: string): ExecutionContext => ({
  workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(), ...(causation ? { causationId: causation } : {}),
});

export type Removal = NonNullable<StoredMessage["removedBy"]>;

/**
 * Projects one provider event into the store, inside the caller's transaction. Answers the message it concerns, or
 * nothing for an event already handled or of a room the workspace does not know.
 */
export async function project(store: ChatRepository, deps: ProjectionDeps, conversation: StoredConversation, event: ProviderEvent,
  context: ExecutionContext, removal?: Removal): Promise<StoredMessage | undefined> {
  const { workspace } = conversation;
  const publish = async (type: string, data: Record<string, unknown>, subject: string) => { await deps.events?.publish(context, type, data, { subject }); };
  if (event.type === "message") {
    const known = await store.messageByEvent(workspace, event.eventId);
    if (known) return undefined;
    // A message sent again under the same id is the same message, whichever event the provider made of it.
    if (await store.message(workspace, event.message.id)) return undefined;
    const root = event.message.root ? await store.messageByEvent(workspace, event.message.root) : undefined;
    const thread = root && !root.thread ? root.id : root?.thread ?? "";
    const position = await store.nextPosition(workspace);
    const sender = event.sender ?? "";
    const members = (await store.members(workspace, conversation.id)).filter((member) => member.state === "active");
    const memberIds = new Set(members.map((member) => member.user));
    // A mention names a member of the conversation; one of someone else is text alone (CHAT-011).
    const mentions = [...new Set(event.message.mentions.map((mention) => mention.user))].filter((user) => memberIds.has(user));
    const message: StoredMessage = {
      workspace, conversation: conversation.id, id: event.message.id, eventId: event.eventId, position, thread, sender, sentAt: event.at,
      mentions, everyone: event.message.everyone, files: event.message.files, ...(event.message.meeting ? { meeting: event.message.meeting } : {}),
    };
    await store.putMessage(message);
    await store.putConversation({
      ...conversation, ...(thread ? {} : { lastPosition: position }), lastActivityAt: Math.max(conversation.lastActivityAt, event.at), changedAt: deps.now(),
    });
    // Whoever writes has read up to what they wrote (Google Chat marks a conversation read when you send).
    if (sender) {
      await store.putRead({ workspace, conversation: conversation.id, user: sender, thread, position, at: deps.now() });
      await store.readNotifications(workspace, sender, conversation.id, thread, position, deps.now());
    }
    // Following (CHAT-022): the root's author, whoever replies and whoever is mentioned in a thread follow it, unless
    // they chose not to.
    const follows = thread ? await store.followers(workspace, conversation.id, thread) : [];
    if (thread) {
      const rootMessage = await store.message(workspace, thread);
      for (const user of new Set([rootMessage?.sender, sender, ...mentions].filter((user): user is string => Boolean(user) && memberIds.has(user!)))) {
        if (!follows.some((follow) => follow.user === user)) {
          const follow = { workspace, conversation: conversation.id, thread, user, following: true, at: deps.now() };
          await store.putFollow(follow);
          follows.push(follow);
        }
      }
    }
    await publish("chat.message.created", { conversation: conversation.id, message: message.id, thread: thread || null, sender }, conversation.id);
    // Who is told (CHAT-032), checked against who belongs now (CHAT-034).
    const roles = await deps.roles(workspace, members.map((member) => member.user));
    for (const member of members) {
      if (member.user === sender || !roles.has(member.user)) continue;
      if (roles.get(member.user) === "guest" && !(await guestsMayRead(store, conversation))) continue;
      const paused = ((await store.pausedUntil(workspace, member.user)) ?? 0) > deps.now();
      const reason: NotificationReason | undefined = notificationReason({
        kind: conversation.kind, notify: member.notify, muted: member.muted, paused, reply: Boolean(thread),
        mentioned: mentions.includes(member.user) || message.everyone,
        following: follows.some((follow) => follow.user === member.user && follow.following),
      });
      if (!reason) continue;
      const id = randomUUID();
      await store.putNotification({ workspace, id, user: member.user, conversation: conversation.id, thread, message: message.id, position, reason, at: deps.now() });
      await publish("chat.notification.created", { notification: id, conversation: conversation.id, thread: thread || null, message: message.id, reason }, member.user);
    }
    return message;
  }
  if (event.type === "edit") {
    const target = await store.messageByEvent(workspace, event.target);
    if (!target || target.editEvent === event.eventId || target.removedAt || (target.editedAt ?? 0) > event.at) return undefined;
    const memberIds = new Set((await store.members(workspace, conversation.id)).filter((member) => member.state === "active").map((member) => member.user));
    const edited: StoredMessage = {
      ...target, editedAt: event.at, editEvent: event.eventId, mentions: [...new Set(event.message.mentions.map((mention) => mention.user))].filter((user) => memberIds.has(user)),
      everyone: event.message.everyone, files: event.message.files,
    };
    await store.putMessage(edited);
    await publish("chat.message.edited", { conversation: conversation.id, message: target.id, thread: target.thread || null }, conversation.id);
    return edited;
  }
  if (event.type === "reaction") {
    if (await store.reactionByEvent(workspace, event.eventId)) return undefined;
    const target = await store.messageByEvent(workspace, event.target);
    if (!target || !event.sender) return undefined;
    await store.putReaction({ workspace, conversation: conversation.id, message: target.id, user: event.sender, emoji: event.emoji, eventId: event.eventId, at: event.at });
    await publish("chat.reaction.changed", { conversation: conversation.id, message: target.id, thread: target.thread || null }, conversation.id);
    return target;
  }
  // A redaction removes a message, or takes a reaction back.
  const reaction = await store.reactionByEvent(workspace, event.target);
  if (reaction) {
    await store.removeReaction(workspace, event.target);
    const target = await store.message(workspace, reaction.message);
    await publish("chat.reaction.changed", { conversation: conversation.id, message: reaction.message, thread: target?.thread || null }, conversation.id);
    return target;
  }
  const target = await store.messageByEvent(workspace, event.target);
  if (!target || target.removedAt || (await store.editState(workspace, target.id))?.retaining) return undefined;
  const by: Removal = removal ?? (event.sender && event.sender === target.sender ? "author" : "manager");
  const removed: StoredMessage = { ...target, removedAt: event.at, removedBy: by };
  await store.putMessage(removed);
  await publish("chat.message.removed", { conversation: conversation.id, message: target.id, thread: target.thread || null, by }, conversation.id);
  return removed;
}

/** A guest reads a conversation only where guests may be, while the organization lets guests use Chat. */
async function guestsMayRead(_store: ChatRepository, conversation: StoredConversation) {
  return conversation.kind === "direct" || (conversation.kind === "space" && conversation.allowsGuests);
}
