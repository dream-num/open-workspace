import { randomUUID } from "node:crypto";
import { namesAgent } from "@open-workspace/core/agent-delegation";
import { isAgentFace } from "@open-workspace/core/agent-face";
import { CONVERSATION, DEFAULT_HISTORY_OFF_EXPIRY_HOURS, MESSAGE_CREATED, hasLinks, type MessageTakeBackMode, type RemovalKind } from "@open-workspace/chat-contracts";
import { mentionKey, organizationGoalAddressed } from "@open-workspace/core/mention";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "@open-workspace/server-core/events";
import { readableFloor } from "./lifecycle.ts";
import { classifyMessageContent, type FileClassificationMeta } from "./classification.ts";
import { mentionedPeople, type ProviderEvent } from "./provider.ts";
import type { ChatRepository, PostSnapshot, PreparedPost, StoredConversation, StoredMember, StoredMessage, StoredNotification } from "./repository.ts";
import { admitsGuests, notificationReason } from "./rules.ts";

export const MAX_LIVE_MEMBERS = 500;

export async function liveMembers(store: Pick<ChatRepository, "activeMemberIds">, workspace: string, conversation: string) {
  const ids = await store.activeMemberIds(workspace, conversation, false, MAX_LIVE_MEMBERS + 1);
  return ids.length <= MAX_LIVE_MEMBERS ? ids : undefined;
}

/*
 * What the provider tells of a room becomes the workspace's: the index of messages, reactions and removals, who
 * follows a thread, who is notified, and the events of each (CHAT-030 to CHAT-032, EVT-01). Two ways lead here: the
 * service, right after it sent something, and the stream of the provider's events (consumer.ts), which also brings
 * what arrived another way or what a crash left between the provider and the database. Each event is handled once
 * whichever comes first: the index keeps the provider's event id, and both run inside a transaction (CAT-05).
 */

export interface ProjectionDeps {
  /** Plain posts only. All inputs come from a locked snapshot. No publication before the position is allocated. */
  stage?: { snapshot: PostSnapshot; accept(post: PreparedPost): void };
  events?: Events;
  /** Whether a person of the organization is still in it, with their role: someone who left is told nothing. Read before the transaction (rolesBefore). */
  roles(workspace: string, users: string[]): Promise<Map<string, string>>;
  /** Drive metadata resolved before the transaction for classifying attached files (CHAT-153). */
  fileMeta?: ReadonlyMap<string, FileClassificationMeta>;
  now(): number;
  /** Hours before ordinary messages accepted while conversation history is off expire; read before the transaction when historyEnabled === false. */
  historyOffExpiryHours?: number;
  /**
   * How long the organization holds a mention before its person is told, read before the transaction (MN1). Above 0
   * the mention's own alert waits (see `raiseMentionAlert`); 0 or absent, it is raised with the message, as before.
   */
  mentionDelaySeconds?: number;
}

/** A mention's own alert is asked for: the notifications module holds it for the organization's delay (MN1). */
export const MENTION_ALERT_REQUESTED = "chat.alert.requested";

/**
 * The organization roles of the active members of these conversations, read before a transaction begins: the stores
 * of other modules, the organization's among them, take no part in Chat's transactions. The projection asks the
 * answer for who is told.
 */
export async function rolesBefore(repository: ChatRepository, roles: ProjectionDeps["roles"], workspace: string, conversations: string[]): Promise<ProjectionDeps["roles"]> {
  const users = new Set<string>();
  for (const id of new Set(conversations)) for (const user of await repository.activeMemberIds(workspace, id)) users.add(user);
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
  context: ExecutionContext, removal?: Removal, kind?: RemovalKind, mode?: MessageTakeBackMode): Promise<StoredMessage | undefined> {
  const { workspace } = conversation;
  const publish = async (type: string, data: Record<string, unknown>, subject: string) => { await deps.events?.publish(context, type, data, { subject }); };
  if (event.type === "message") {
    if (event.message.id.startsWith("daily-report-") && !isAgentFace(event.message.app?.personalFace)) return;
    if (event.message.id.startsWith("announcement-") && event.message.app?.organizationAgent !== true) return;
    if (event.message.id.startsWith("bridge-") && !(event.message.app?.platform && /^rule:[a-f0-9]{64}$/.test(event.message.app.connector))) return;
    if (!deps.stage && await store.hasMessage(workspace, event.message.id, event.eventId)) return undefined;
    const root = event.message.root ? await store.messageByEvent(workspace, event.message.root) : undefined;
    const thread = root && !root.thread ? root.id : root?.thread ?? "";
    const app = event.message.app;
    const sender = app?.connector ?? event.sender ?? "";
    if (app) context = { ...context, actor: { id: sender, name: app.name, kind: app.personalFace || app.organizationAgent || app.spaceAgent ? "agent" : "service" }, taskId: app.task };
    else if (namesAgent(context)) {
      context = {
        ...context,
        actor: {
          id: context.actor.agent?.id ?? context.actor.id,
          name: context.actor.agent?.name ?? context.actor.name,
          kind: context.actor.kind === "service" ? "service" : "agent",
        },
      };
    } else if (sender && context.actor.kind === "system") context = { ...context, actor: { id: sender, name: sender, kind: "person" } };
    const follows = thread ? await store.followers(workspace, conversation.id, thread) : [];
    const rootMessage = thread ? (root?.id === thread ? root : await store.message(workspace, thread)) : undefined;
    const mentioned = mentionedPeople(event.message.mentions);
    const selected = conversation.kind === "space" && !event.message.everyone
      ? [...mentioned, ...(thread ? [sender, rootMessage?.sender ?? "", ...follows.filter(follow => follow.following).map(follow => follow.user)] : [])]
      : undefined;
    // A message confirmed for some members is told to those alone: anyone added while it was on its way was not
    // approved, and is given the conversation from after it (below).
    const audience = event.message.audience ? new Set(event.message.audience) : undefined;
    const projected = deps.stage?.snapshot.members ?? await store.projectionMembers(workspace, conversation.id, selected);
    const members = audience ? projected.filter(member => audience.has(member.user)) : projected;
    // Resolve before any write or event. A concurrently expanded audience can require a fresh organization role snapshot.
    const roles = await deps.roles(workspace, members.map(member => member.user));
    // Probe one extra member before locking the counter. A partial list must never
    // exclude a reader, even when the notification projection selected only a few.
    let liveCandidates: string[] | undefined;
    if (deps.events) {
      if (selected) {
        liveCandidates = deps.stage ? deps.stage.snapshot.candidates : await liveMembers(store, workspace, conversation.id);
      } else if (projected.length <= MAX_LIVE_MEMBERS) {
        liveCandidates = projected.map(member => member.user);
      }
    }
    const memberIds = new Set(members.map((member) => member.user));
    // A mention names a member of the conversation; one of someone else is text alone (CHAT-011).
    const mentions = mentioned.filter((user) => memberIds.has(user));
    const isEphemeral = conversation.kind === "ephemeral";
    const classifiedAt = isEphemeral || event.message.files.length === 0 || deps.fileMeta !== undefined ? deps.now() : undefined;
    const classified = !isEphemeral && classifiedAt !== undefined ? classifyMessageContent(event.message, deps.fileMeta) : undefined;
    const historyOff = conversation.kind !== "self" && !isEphemeral && conversation.historyEnabled === false;
    const expiryHours = deps.historyOffExpiryHours ?? DEFAULT_HISTORY_OFF_EXPIRY_HOURS;
    const ephemeralUnreadExpiresAt = isEphemeral && conversation.ephemeralConfig
      ? event.at + conversation.ephemeralConfig.unreadSeconds * 1000
      : undefined;
    const expiresAt = ephemeralUnreadExpiresAt ?? (historyOff ? event.at + expiryHours * 3_600_000 : undefined);
    const draft: Omit<StoredMessage, "position"> = {
      workspace, conversation: conversation.id, id: event.message.id, eventId: event.eventId, thread, sender, sentAt: event.at,
      historyEnabled: isEphemeral ? false : !historyOff,
      ...(ephemeralUnreadExpiresAt !== undefined ? { unreadExpiresAt: ephemeralUnreadExpiresAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(isEphemeral && classifiedAt !== undefined ? { classifiedAt } : {}),
      ...(app ? { app: { name: app.name, ...(isAgentFace(app.personalFace) && { personalFace: app.personalFace }), ...(app.spaceAgent === true && { spaceAgent: true, ...(isAgentFace(app.spaceFace) && { spaceFace: app.spaceFace }) }), ...(app.organizationAgent === true && { organizationAgent: true }), ...(app.platform && /^rule:[a-f0-9]{64}$/.test(app.connector) && { platform: app.platform }), requester: app.requester, task: app.task, state: app.state, ...(app.kept && { kept: app.kept }) } } : {}),
      ...(app?.sequence !== undefined ? { stateSequence: app.sequence } : {}),
      ...(classified ? {
        ...(classified.hasImage ? { hasImage: true } : {}),
        ...(classified.hasVideo ? { hasVideo: true } : {}),
        ...(classified.hasLink ? { hasLink: true } : {}),
        ...(classified.hasFile ? { hasFile: true } : {}),
        classifiedAt,
      } : {}),
      mentions, everyone: event.message.everyone, files: event.message.files, ...(!isEphemeral && event.message.links?.length ? { links: event.message.links } : {}), ...(event.message.shared ? { shared: event.message.shared } : {}), ...(event.message.meeting ? { meeting: event.message.meeting } : {}),
      // The message says whether its transcript is being made; a recording another client sent has none coming.
      ...(event.message.voice ? { voice: { ...event.message.voice, transcript: event.message.voice.transcript ?? "none" } } : {}),
      ...(event.message.clip ? { clip: event.message.clip } : {}),
      ...(!isEphemeral && event.message.linkPreview ? { linkPreview: event.message.linkPreview } : {}),
    };
    const plain = ["space", "group", "direct"].includes(conversation.kind) && sender && !app && !thread && !audience
      && !mentions.length && !draft.everyone && !draft.files.length;
    // Where the organization holds mentions, what marks the message as a mention for a member it names waits for the
    // delay (MN1; the owner, 2026-12-10): for every such member it reaches, whatever they chose to be told of.
    const reaches = (user: string) => (Boolean(app) || user !== sender) && roles.has(user) && (roles.get(user) !== "guest" || admitsGuests(conversation));
    const marksHeld = new Set((deps.mentionDelaySeconds ?? 0) > 0
      ? members.map((member) => member.user).filter((user) => (mentions.includes(user) || draft.everyone) && reaches(user)) : []);
    async function alertCandidates() {
      // Who is told (CHAT-032), checked against who belongs now (CHAT-034).
      const notifications: Omit<StoredNotification, "position">[] = [];
      let blockedBy: Set<string> | undefined;
      for (const member of members) {
        if ((!app && member.user === sender) || !roles.has(member.user)) continue;
        if (roles.get(member.user) === "guest" && !admitsGuests(conversation)) continue;
        const told = { kind: conversation.kind, notify: member.notify, muted: member.muted, reply: Boolean(thread), following: follows.some((follow) => follow.user === member.user && follow.following) };
        const named = mentions.includes(member.user) || draft.everyone;
        const held = marksHeld.has(member.user);
        // The message is delivered at once; only the mention's own alert waits for the organization's delay (MN1; the
        // owner, 2026-12-10). The message is told of now by the conversation's own rules as if nobody were named, with the
        // follows as they were before it, so whoever hears of mentions only hears nothing until the delay ends.
        const reason = notificationReason({ ...told, mentioned: named && !held });
        if (held) {
          // What marks it as a mention for this person is held back, and its alert asked of the notifications module, for
          // every member it names whatever they chose. The event reaches every member of the conversation and their
          // programs, so it says nothing of what this one chose: whether the alert tells them anything is asked of Chat
          // on the server when the delay ends (`alertTells`, MENTION_ALERTS). One who muted the conversation, chose to be
          // told of nothing there or paused notifications then gets the marks alone, and an Undo drops it like any other.
          await store.holdMentionMarks(workspace, conversation.id, draft.id, [member.user], deps.now());
          await publish(MENTION_ALERT_REQUESTED, { conversation: conversation.id, thread: thread || null, message: draft.id, person: member.user }, conversation.id);
        }
        if (!reason) continue;
        // Only read blocks once per shared post, and only if somebody would be alerted.
        if (!app && (conversation.kind === "group" || conversation.kind === "space")) {
          blockedBy ??= new Set(deps.stage ? deps.stage.snapshot.blockedBy
            : (await store.directBlocks(workspace, sender)).filter(row => row.peer === sender).map(row => row.user));
          if (blockedBy.has(member.user)) continue;
        }
        const at = deps.now();
        if ((member.conversationPausedUntil ?? 0) > at) continue;
        notifications.push({ workspace, id: randomUUID(), user: member.user, conversation: conversation.id, thread, message: draft.id, reason, at });
      }
      return notifications;
    }
    const created = {
      type: MESSAGE_CREATED, subject: conversation.id, liveCandidates,
      data: { conversation: conversation.id, message: draft.id, thread: thread || null, sender },
    };
    const notification = ({ id, reason, user }: Omit<StoredNotification, "position">) => ({
      subject: user, data: { notification: id, conversation: conversation.id, thread: thread || null, message: draft.id, reason },
    });
    if (deps.stage) {
      if (!plain || event.message.mentions.length || event.message.root || draft.thread) throw new Error("Expected a plain post.");
      const alerts = await alertCandidates();
      if (alerts.length > 100) return;
      deps.stage.accept({
        entry: draft, at: deps.now(), alerts,
        publications: added => [
          { context, ...created },
          ...added.map(alert => ({ context, type: "chat.notification.created", ...notification(alert) })),
        ],
      });
      return;
    }
    // Plain posts have no held marks. Prepare alerts before touching the shared
    // counter, then apply the same pause filter inside the message statement.
    const combined = plain && store.appendWithNotifications && members.length > 0 && members.length <= 100
      ? await store.appendWithNotifications(draft, deps.now(), await alertCandidates())
      : undefined;
    const position = combined?.position ?? (plain ? await store.appendPlainMessage(draft, deps.now()) : await store.nextPosition(workspace));
    const message = { ...draft, position };
    if (!plain) {
      await store.putMessage(message);
      await store.putConversation({
        ...conversation, ...(thread ? {} : { lastPosition: position }), lastActivityAt: Math.max(conversation.lastActivityAt, event.at), changedAt: deps.now(),
      });
    }
    // Replies do not advance the main timeline position, but they also bring back a hidden DM.
    if (rootMessage && conversation.kind === "direct") {
      for (const member of await store.members(workspace, conversation.id)) {
        if (member.hiddenThrough !== undefined && position > member.hiddenThrough && rootMessage.position >= readableFloor(member)) {
          await store.setHidden(workspace, conversation.id, member.user, null, deps.now());
        }
      }
    }
    if (audience) {
      // Someone added between the approval and this message, given none of the earlier history, would read it: they
      // are given what follows it instead, as if added just after it (AGP-031, issue #479). Whoever was added with
      // earlier history reads it as part of that history, which is what the one adding them gave.
      for (const member of await store.members(workspace, conversation.id)) {
        if (member.state !== "active" || audience.has(member.user) || member.history.mode !== "none" || member.firstPosition > position) continue;
        await store.putMember({ ...member, firstPosition: position + 1, changedAt: deps.now() });
      }
    }
    // Whoever writes has read up to what they wrote (Google Chat marks a conversation read when you send).
    if (!plain && sender && !app) {
      await store.putRead({ workspace, conversation: conversation.id, user: sender, thread, position, at: deps.now() });
      await store.readNotifications(workspace, sender, conversation.id, thread, position, deps.now());
    }
    // Following (CHAT-022): the root's author, whoever replies and whoever is mentioned in a thread follow it, unless
    // they chose not to. Following because one was mentioned is part of the mention: where its marks are held, the
    // follow waits with them (`raiseMentionAlert`), and an Undo leaves it unmade.
    if (thread) {
      const rootAuthor = rootMessage?.app ? undefined : rootMessage?.sender;
      const writer = app ? undefined : sender;
      for (const user of new Set([rootAuthor, writer, ...mentions].filter((user): user is string => Boolean(user) && memberIds.has(user!)))) {
        if (user !== rootAuthor && user !== writer && marksHeld.has(user)) continue;
        if (!follows.some((follow) => follow.user === user)) {
          const follow = { workspace, conversation: conversation.id, thread, user, following: true, at: deps.now() };
          await store.putFollow(follow);
          follows.push(follow);
        }
      }
    }
    // Plain posts cannot produce a held mention between the message and its notifications.
    // Insert them together to shorten the time other nodes wait for the counter row.
    const together = plain && deps.events?.publishTogether;
    if (deps.events && !together) {
      await deps.events.publish(context, created.type, created.data, { subject: created.subject, liveCandidates });
    }
    const added = combined?.added ?? await store.addNotifications(workspace, (await alertCandidates()).map(alert => ({ ...alert, position })));
    if (deps.events && (added.length || together)) {
      const entries = added.map(notification);
      if (together) await together(context, [created, ...entries.map(entry => ({ ...entry, type: "chat.notification.created" }))]);
      else if (deps.events.publishBatch && added.length > 1) await deps.events.publishBatch(context, "chat.notification.created", entries);
      else for (const entry of entries) await publish("chat.notification.created", entry.data, entry.subject);
    }
    if (!app && !namesAgent(context) && sender && event.message.picked && conversation.kind !== "ephemeral") {
      const seen = new Set<string>();
      for (const { ref } of event.message.mentions) {
        if (ref.resource.type !== CONVERSATION || ref.resource.workspace !== workspace || ref.resource.id !== conversation.id
          || ref.anchor?.kind !== "message" || ref.anchor.id !== message.id || (ref.kind === "person" && !mentions.includes(ref.id))) continue;
        if (conversation.encrypted && ref.kind === "connector") continue;
        const key = mentionKey(ref);
        if (seen.has(key)) continue;
        seen.add(key);
        if (ref.kind === "organizationAgent") {
          if (!conversation.encrypted && conversation.kind === "space") {
            await publish(organizationGoalAddressed, { conversation: conversation.id, message: message.id, author: sender, address: ref.id }, conversation.id);
          }
          continue;
        }
        await publish("chat.mention.created", { mention: ref, author: { kind: "person", id: sender }, readable: ref.kind === "person" && roles.has(ref.id) }, conversation.id);
      }
    }
    return message;
  }
  if (event.type === "edit") {
    const target = await store.messageByEvent(workspace, event.target);
    // A voice message's text is its transcript, which only the workspace writes: an edit of one changes nothing.
    if (!target || target.voice || target.editEvent === event.eventId || target.removedAt) return undefined;
    const app = event.message.app;
    if (target.conversation !== conversation.id) return undefined;
    // Task updates follow the caller's sequence even when Matrix delivers or timestamps them out of order.
    if (target.stateSequence !== undefined && (app?.sequence === undefined || app.sequence <= target.stateSequence)) return undefined;
    if (app?.sequence === undefined && (target.editedAt ?? 0) > event.at) return undefined;
    if (target.app) {
      if (!app || app.connector !== target.sender || app.requester !== target.app.requester || app.task !== target.app.task
        || (await store.editState(workspace, target.id))?.retaining) return undefined;
    } else if (app || event.sender !== target.sender) return undefined;
    const memberIds = new Set((await store.members(workspace, conversation.id)).filter((member) => member.state === "active").map((member) => member.user));
    const editedAt = deps.now();
    const editClassified = event.message.files.length === 0 || deps.fileMeta !== undefined
      ? classifyMessageContent(event.message, deps.fileMeta)
      : {
        hasImage: Boolean(target.hasImage),
        hasVideo: Boolean(target.hasVideo),
        hasLink: hasLinks(event.message.text, event.message.mentions, event.message.everyone),
        hasFile: Boolean(target.hasFile),
      };
    const { hasImage: _hi, hasVideo: _hv, hasLink: _hl, hasFile: _hf, classifiedAt: _ca, links: _priorLinks, linkPreview: _oldPreview, ...targetBase } = target;
    const edited: StoredMessage = {
      ...targetBase, ...(app?.sequence !== undefined ? { stateSequence: app.sequence } : {}),
      ...(app && target.app ? { app: { ...target.app, name: app.name, state: app.state, kept: app.kept } } : {}), editedAt: event.at, editEvent: event.eventId, mentions: mentionedPeople(event.message.mentions).filter((user) => memberIds.has(user)),
      everyone: event.message.everyone, files: event.message.files,
      ...(editClassified.hasImage ? { hasImage: true } : {}),
      ...(editClassified.hasVideo ? { hasVideo: true } : {}),
      ...(editClassified.hasLink ? { hasLink: true } : {}),
      ...(editClassified.hasFile ? { hasFile: true } : {}),
      ...(event.message.files.length === 0 || deps.fileMeta !== undefined || target.classifiedAt !== undefined ? { classifiedAt: editedAt } : {}),
      ...(event.message.links?.length ? { links: event.message.links } : {}),
      ...(event.message.linkPreview ? { linkPreview: event.message.linkPreview } : {}),
    };
    await store.putMessage(edited);
    await publish("chat.message.edited", { conversation: conversation.id, message: target.id, thread: target.thread || null }, conversation.id);
    // Whoever the edit no longer names: a mention still held for them tells nobody (MN1, decision 0094).
    // Where the edit takes "everyone" out, that is every member it does not name itself.
    const unnamed = target.everyone && !edited.everyone
      ? [...memberIds].filter((id) => id !== target.sender && !edited.mentions.includes(id))
      : edited.everyone ? [] : target.mentions.filter((id) => !edited.mentions.includes(id));
    for (const user of unnamed) {
      await publish("chat.mention.removed", { mention: { kind: "person", id: user, resource: { workspace, type: CONVERSATION, id: conversation.id }, anchor: { kind: "message", id: target.id } } }, conversation.id);
    }
    return edited;
  }
  if (event.type === "transcript") {
    // The words of a voice message: from now on the text it has, found by search and read like any message's (VOI-033).
    const target = await store.messageByEvent(workspace, event.target);
    if (!target?.voice || target.removedAt || target.editEvent === event.eventId || (await store.editState(workspace, target.id))?.retaining) return undefined;
    const transcribedLink = hasLinks(event.message.text, [], false);
    const { hasLink: _prevLink, ...transcriptBase } = target;
    const transcribed: StoredMessage = {
      ...transcriptBase,
      editEvent: event.eventId,
      ...(transcribedLink ? { hasLink: true } : {}),
      classifiedAt: deps.now(),
      voice: { ...target.voice, transcript: "ready", ...(event.language ? { language: event.language } : {}) },
    };
    await store.putMessage(transcribed);
    await publish("chat.message.transcribed", { conversation: conversation.id, message: target.id, thread: target.thread || null, state: "ready" }, conversation.id);
    return transcribed;
  }
  if (event.type === "reaction") {
    if (await store.reactionByEvent(workspace, event.eventId)) return undefined;
    const target = await store.messageByEvent(workspace, event.target);
    if (!target || !event.sender) return undefined;
    await store.putReaction({ workspace, conversation: conversation.id, message: target.id, user: event.sender, emoji: event.emoji, eventId: event.eventId, at: event.at });
    const source = { conversation: conversation.id, message: target.id, thread: target.thread || null };
    await publish("chat.reaction.changed", source, conversation.id);
    await publish("chat.reaction.added", { ...source, emoji: event.emoji, reactor: event.sender }, conversation.id);
    return target;
  }
  // A redaction removes a message, or takes a reaction back.
  const reaction = await store.reactionByEvent(workspace, event.target);
  if (reaction) {
    await store.removeReaction(workspace, event.target);
    const target = await store.message(workspace, reaction.message);
    const source = { conversation: conversation.id, message: reaction.message, thread: target?.thread || null };
    await publish("chat.reaction.changed", source, conversation.id);
    await publish("chat.reaction.removed", { ...source, emoji: reaction.emoji, reactor: reaction.user }, conversation.id);
    return target;
  }
  const target = await store.messageByEvent(workspace, event.target);
  if (!target || target.removedAt || (await store.editState(workspace, target.id))?.retaining) return undefined;
  const by: Removal = removal ?? event.decision?.by ?? (event.sender && event.sender === target.sender ? "author" : "manager");
  const removedKind: RemovalKind = kind ?? event.decision?.kind ?? "remove";
  const removedMode: MessageTakeBackMode = mode ?? event.decision?.mode ?? (removedKind === "recall" ? "recall" : "remove");
  const { shared: _shared, meeting: _meeting, voice: _voice, links: _links, linkPreview: _linkPreview, hasImage: _rhi, hasVideo: _rhv, hasLink: _rhl, hasFile: _rhf, classifiedAt: _rca, ...rest } = target;
  const removed: StoredMessage = {
    ...rest,
    removedAt: event.at,
    removedBy: by,
    removedKind,
    removedMode,
    mentions: [],
    everyone: false,
    files: [],
  };
  await store.putMessage(removed);
  await publish("chat.message.removed", { conversation: conversation.id, message: target.id, thread: target.thread || null, by, kind: removedKind }, conversation.id);
  return removed;
}

/**
 * Raises a mention's own alert for one person, once the notifications module says they were told (MN1; the owner,
 * 2026-12-10): from now on the message counts as a mention for them and shows in their Mentions view, and Chat's
 * notification of it, which their page, their phone and their agent hear of, says `mention`. A reply that names them
 * makes them follow its thread now, unless they chose not to follow it. By the conversation's rules as they are now,
 * one who muted it, chose to be told of nothing there or paused notifications gets the marks and no notification.
 * Nothing where the mark was not held back for them, the message is gone, or it no longer names them.
 */
export async function raiseMentionAlert(store: ChatRepository, deps: Pick<ProjectionDeps, "events" | "now">, context: ExecutionContext, message: string, user: string): Promise<boolean> {
  const { workspace } = context;
  if (!await store.liftMentionMark(workspace, message, user)) return false;
  const found = await store.message(workspace, message);
  if (!found || found.removedAt || !(found.mentions.includes(user) || found.everyone)) return false;
  const member = await store.member(workspace, found.conversation, user);
  if (member?.state !== "active") return false;
  if (found.thread && found.mentions.includes(user) && !(await store.followers(workspace, found.conversation, found.thread)).some((follow) => follow.user === user)) {
    await store.putFollow({ workspace, conversation: found.conversation, thread: found.thread, user, following: true, at: deps.now() });
  }
  if (!await alerts(store, deps.now, found, member)) return true;
  const id = randomUUID();
  await store.putNotification({ workspace, id, user, conversation: found.conversation, thread: found.thread, message: found.id, position: found.position, reason: "mention", at: deps.now() });
  await deps.events?.publish(context, "chat.notification.created", { notification: id, conversation: found.conversation, thread: found.thread || null, message: found.id, reason: "mention" }, { subject: user });
  return true;
}

/** Whether a mention alerts this member now: not where they muted the conversation, chose None there or paused notifications. */
async function alerts(store: ChatRepository, now: () => number, message: StoredMessage, member: Pick<StoredMember, "user" | "notify" | "muted" | "conversationPausedUntil">) {
  const conversation = await store.conversation(message.workspace, message.conversation);
  if (!message.app && (await store.directBlocks(message.workspace, member.user)).some(row => row.user === member.user && row.peer === message.sender)) return false;
  return Boolean(conversation && notificationReason({ kind: conversation.kind, notify: member.notify, muted: member.muted, mentioned: true, reply: Boolean(message.thread), following: true }))
    && (member.conversationPausedUntil ?? 0) <= now() && ((await store.pausedUntil(message.workspace, member.user)) ?? 0) <= now();
}

/**
 * Whether a held mention's alert tells its person anything when its delay ends (MN1, `MENTION_ALERTS`), by their own
 * choices as they are then, the same rule `raiseMentionAlert` follows. The notifications module asks it on the server,
 * so a member's choices travel in no event: `chat.alert.requested` reaches every member of the conversation. Nothing
 * where the message is gone, no longer names them or they left; a place that is not a message of Chat tells.
 */
export async function alertTells(store: ChatRepository, now: () => number, workspace: string, user: string,
  place: { resource: { type: string; id: string }; anchor?: { kind: string; id: string } }): Promise<boolean> {
  if (place.resource.type !== CONVERSATION || place.anchor?.kind !== "message") return true;
  const found = await store.message(workspace, place.anchor.id);
  if (!found || found.conversation !== place.resource.id || found.removedAt || !(found.mentions.includes(user) || found.everyone)) return false;
  const member = await store.member(workspace, found.conversation, user);
  return member?.state === "active" && alerts(store, now, found, member);
}
