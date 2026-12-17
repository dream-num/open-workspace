import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition, EventEnvelope } from "@open-workspace/core/event";
import type { NotificationRequest } from "@open-workspace/core/notification";
import { isOfficeMentionId, mentionKeyKind, officeMentionAnchorOf } from "@open-workspace/core/office-mention";
import type { MentionAlerts } from "@open-workspace/server-core/notifications";
import type { NotificationsRepository } from "./repository.ts";
import type { MentionHolds, MentionToHold } from "./mentions.ts";
import type { NotificationsService } from "./service.ts";

/*
 * The events the notifications module listens to, found by their declared type in the loaded modules' manifests, and
 * what each becomes (K3). A module that only publishes what happened is told about here; one with more to say, such
 * as the calendar with an event's time, uses the port instead (platform/server-core/src/notifications.ts).
 *
 * - `<module>.mention.created`, from any module (PEO-006): the person mentioned is told once per mention, and one who
 *   could not open the place only that they were mentioned (PEO-005). The data is `MentionCreated` of the core. They
 *   are told after the organization's delay, and not at all when the mention is taken back first (MN1, mentions.ts).
 * - `<module>.mention.removed`, from any module: a mention still held for that person at that place tells nobody.
 * - `chat.notification.created`: Chat has decided who is told and why; its subject is that person. Told at once.
 * - `chat.alert.requested`: where the organization holds mentions, Chat delivers the message at once and asks for the
 *   mention's own alert apart (the owner, 2026-12-10). It is held like any mention, under the key of the message, and
 *   when it is told it takes the place of what the person was told of the message before. Chat raises its own marks
 *   when `notifications.mention.told` says so. The event says nothing of what the person chose, since every member
 *   of the conversation may read it: whether it tells anything is asked of Chat when its delay ends (`MENTION_ALERTS`).
 *   For a member who muted the conversation, chose None there or paused notifications it tells nothing and only lets
 *   Chat raise its marks; it can be undone like any other.
 * - `rtc.invitation.offered`, `.answered`, `.closed`: a call rings on the invitee's phones and stops ringing; one
 *   nobody answered leaves a missed call (RTC-056).
 *
 * The key is made from the place, not from the event: a mention in a chat message and Chat's own notification of the
 * same message are one thing told once.
 */

/** The event types listened to that are not found by a pattern. */
const KNOWN = ["files.file.shared", "chat.notification.created", "chat.alert.requested", "chat.message.removed", "rtc.invitation.offered", "rtc.invitation.answered", "rtc.invitation.closed"];
const MENTION = /^[a-z][a-z0-9]*\.mention\.created$/;
const MENTION_REMOVED = /^[a-z][a-z0-9]*\.mention\.removed$/;

/** The app a module's notifications belong to, where it is not the module itself. */
const APPS: Record<string, string> = { exchange: "office", rtc: "meet" };
export const appOf = (module: string) => APPS[module] ?? module;

const placeKey = (type: string, id: string, anchor?: { kind: string; id: string }) => `place:${type}:${id}${anchor ? `:${mentionKeyKind(anchor.kind)}:${anchor.id}` : ""}`;
/** Where a resource opens in the page, for the types whose address is known; else its app. */
function linkOf(module: string, resource: { type: string; id: string }, anchor?: { kind: string; id: string }): string {
  if (resource.type === "drive.file") {
    const file = encodeURIComponent(resource.id);
    if (module === "exchange" && anchor?.kind === "base-field") {
      return `/#/file/${file}?${new URLSearchParams({ baseField: anchor.id })}`;
    }
    const at = module === "office" && officeMentionAnchorOf(anchor);
    if (at && at.place === "comment" && at.unit === resource.id && isOfficeMentionId(at.mentionId)) {
      return `/#/file/${file}?${new URLSearchParams({ commentId: at.mentionId })}`;
    }
    if (at && at.unit === resource.id && isOfficeMentionId(at.mentionId)) {
      return `/#/file/${file}?${new URLSearchParams({ mentionId: at.mentionId })}`;
    }
    return `/d/${file}`;
  }
  if (resource.type === "todos.item") return `/#/tasks/item/${encodeURIComponent(resource.id)}`;
  if (resource.type === "calendar.event") return `/#/calendar?event=${encodeURIComponent(resource.id)}&anchor=1`;
  if (resource.type === "chat.conversation") return `/#/chat/c/${encodeURIComponent(resource.id)}${anchor?.kind === "message" ? `/m/${encodeURIComponent(anchor.id)}` : ""}`;
  return `/#/${appOf(module)}`;
}

interface Mention {
  mention?: { kind?: string; id?: string; resource?: { type?: string; id?: string }; anchor?: { kind?: string; id?: string } };
  author?: { id?: string; for?: string };
  readable?: boolean;
  reason?: string;
  order?: number;
  putBackAfter?: number;
}
interface ChatNotice { conversation?: string; thread?: string | null; message?: string; reason?: string; person?: string }
interface Invitation { call?: string; invitee?: string; expiresAt?: number; state?: string }

// Delivery can finish after a read. Reconcile from either event against Chat's current positions,
// never advance a conversation or a sibling thread just because one alert was opened.
export async function reconcileChatRead(event: EventEnvelope, service: NotificationsService, repository: NotificationsRepository, alerts?: MentionAlerts) {
  const { workspace, subject: user } = event;
  if (!user || !alerts?.readMessages) return;
  const data = event.data as { conversation?: string; notification?: string; app?: string };
  if (event.type === "notifications.notification.created" && data.app !== "chat") return;
  const created = data.notification && await repository.get(workspace, data.notification);
  if (created && (created.user !== user || created.readAt !== undefined)) return;
  const conversation = created ? created.resource?.id : data.conversation;
  if (!conversation) return;
  const prefix = placeKey("chat.conversation", conversation, { kind: "message", id: "" });
  const context: ExecutionContext = { ...contextOf(event), actor: { id: user, name: user, kind: "person" } };
  let before: string | undefined;
  do {
    const page = created ? [created] : await repository.list(workspace, user, { app: "chat", resourceId: conversation, unread: true, before, limit: 100 });
    const ids = new Map(page.filter(row => row.key.startsWith(prefix)).map(row => [row.key.slice(prefix.length), row.id]));
    if (ids.size) {
      const read = await alerts.readMessages(workspace, user, conversation, [...ids.keys()]);
      const notifications = read.flatMap(id => ids.has(id) ? [ids.get(id)!] : []);
      if (notifications.length) await service.read(context, { ids: notifications });
    }
    before = page.length === 100 ? page[page.length - 1].id : undefined;
  } while (before);
}

/** The event types to subscribe to, of those the loaded modules declare. */
export const listenedTypes = (declared: readonly EventDefinition[]) => declared.map((definition) => definition.type)
  .filter((type) => MENTION.test(type) || MENTION_REMOVED.test(type) || KNOWN.includes(type));

const contextOf = (event: EventEnvelope): ExecutionContext => ({
  workspace: event.workspace, actor: { id: event.actorid, name: event.actorid, kind: event.actorkind === "person" || event.actorkind === "agent" ? event.actorkind : "system" },
  scopes: [], channel: "automation", requestId: event.requestid, correlationId: event.correlationid, causationId: event.id,
});
const personOf = (event: EventEnvelope) => event.actorkind === "person" || event.actorkind === "agent" ? event.actorid : undefined;

/** What a listened event asks for: a notification, or nothing. */
export function requestOf(event: EventEnvelope): NotificationRequest | undefined {
  const app = appOf(event.module);
  if (event.type === "files.file.shared") {
    const { id, recipient, kind } = event.data as { id: string; recipient: string; kind?: string };
    const actor = personOf(event);
    if (!id || !recipient) return;
    return {
      recipients: [recipient], app: "drive", category: "shared", actor, key: `share:${event.id}`,
      resource: { type: "drive.file", id },
      link: kind === "folder" || kind === "project" ? `/#/${kind}/${encodeURIComponent(id)}` : `/d/${encodeURIComponent(id)}`,
      title: { id: "notifications.fileShared", params: { actor: { person: actor ?? "" } } },
      attention: { kind: "drive.file.shared" },
    };
  }
  if (MENTION.test(event.type)) {
    const { mention, author, readable } = event.data as Mention;
    // Groups and agents are named in a mention too; only a person is told (see DESIGN.md, Open).
    if (!mention?.id || mention.kind !== "person" || !mention.resource?.type || !mention.resource.id) return undefined;
    const resource = { type: mention.resource.type, id: mention.resource.id };
    const anchor = mention.anchor?.kind && mention.anchor.id ? { kind: mention.anchor.kind, id: mention.anchor.id } : undefined;
    const actor = author?.id ?? personOf(event);
    return {
      recipients: [mention.id], app, category: "mention", key: placeKey(resource.type, resource.id, anchor),
      title: { id: "notifications.mention.title", params: { actor: { person: actor ?? "" }, where: anchor?.kind ?? "other" } },
      ...(readable === false ? { body: { id: "notifications.mention.hidden", params: { actor: { person: actor ?? "" } } } } : {}),
      link: linkOf(event.module, resource, anchor), resource, ...(actor ? { actor } : {}),
    };
  }
  if (event.type === "chat.notification.created" || event.type === "chat.alert.requested") {
    const alert = event.type === "chat.alert.requested";
    const { conversation, message, person, reason = alert ? "mention" : "all" } = event.data as ChatNotice;
    const recipient = alert ? person : event.subject;
    if (!recipient || !conversation || !message) return undefined;
    const actor = personOf(event);
    const anchor = { kind: "message", id: message };
    return {
      recipients: [recipient], app, category: reason === "mention" ? "mention" : "message", key: placeKey("chat.conversation", conversation, anchor),
      title: actor ? { id: "notifications.chat.title", params: { actor: { person: actor }, reason } } : { id: "notifications.chat.unnamed", params: { reason } },
      link: linkOf(event.module, { type: "chat.conversation", id: conversation }, anchor), resource: { type: "chat.conversation", id: conversation },
      ...(actor ? { actor } : {}), urgency: reason === "direct" || reason === "mention" ? "high" : "normal",
    };
  }
  if (event.type === "rtc.invitation.offered") {
    const { call, invitee, expiresAt } = event.data as Invitation;
    const actor = personOf(event);
    if (!call || !invitee) return undefined;
    return {
      recipients: [invitee], app, category: "call", key: `call:${call}:ring`, title: { id: "notifications.call.ringing", params: { actor: { person: actor ?? "" } } },
      link: `/#/meet/call/${encodeURIComponent(call)}`, ...(actor ? { actor } : {}), urgency: "high",
      call: { id: call, state: "ringing", ...(expiresAt !== undefined ? { expiresAt } : {}) },
    };
  }
  return undefined;
}

/**
 * The mention a listened event is of, with what is told of it: a module's mention event, or Chat's notification of
 * one. `order` is the event's place among the events, by which a removal handled first still wins.
 */
export function mentionOf(event: EventEnvelope, order: number): MentionToHold | undefined {
  const request = requestOf(event);
  if (!request) return undefined;
  if (MENTION.test(event.type)) {
    const { mention, author, readable, putBackAfter } = event.data as Mention;
    const anchor = mention?.anchor?.kind && mention.anchor.id ? { kind: mention.anchor.kind, id: mention.anchor.id } : undefined;
    // Whoever may take it back is the person: where an agent wrote it, the person it acted for (PEO-008).
    const owner = author?.for ?? author?.id ?? request.actor;
    // In Chat the message was told of at once by the conversation's own rules: the mention takes that telling's place.
    return { person: request.recipients[0], ...(owner ? { author: owner } : {}), ...(request.resource ? { resource: request.resource } : {}), ...(anchor ? { anchor } : {}), readable: readable !== false, request,
      ...(request.resource?.type === "chat.conversation" ? { replaces: true } : {}), ...(putBackAfter !== undefined ? { putBackAfter } : {}), order };
  }
  if (event.type === "chat.alert.requested") {
    const { message } = event.data as ChatNotice;
    // Whatever else the event says is not read: whether the alert tells anything is Chat's to answer when it is due.
    return { person: request.recipients[0], ...(request.actor ? { author: request.actor } : {}), ...(request.resource ? { resource: request.resource } : {}), ...(message ? { anchor: { kind: "message", id: message } } : {}), readable: true, request, replaces: true,
      alert: true, order };
  }
  return undefined;
}

/**
 * Hands a listened event to the service. Delivery is at least once: the key makes a second one tell nobody. A mention
 * goes to `holds`, which tells it at once or after the organization's delay.
 */
export async function handleEvent(event: EventEnvelope, service: NotificationsService, holds?: MentionHolds, outboxOrder = Date.parse(event.time)): Promise<void> {
  const context = contextOf(event);
  // A module that knows the order of a mention's events better than the outbox, such as a document's revision when
  // two commits are delivered at once (MN2), says so in the event; every event of that mention then carries it.
  const given = (event.data as Mention | undefined)?.order;
  const order = (MENTION.test(event.type) || MENTION_REMOVED.test(event.type)) && typeof given === "number" && Number.isFinite(given) ? given : outboxOrder;
  if (MENTION_REMOVED.test(event.type)) {
    const { mention, reason } = event.data as Mention;
    if (!mention?.id || mention.kind !== "person" || !mention.resource?.type || !mention.resource.id) return;
    const anchor = mention.anchor?.kind && mention.anchor.id ? { kind: mention.anchor.kind, id: mention.anchor.id } : undefined;
    await holds?.removed(context, placeKey(mention.resource.type, mention.resource.id, anchor), mention.id, reason === "deleted" ? "deleted" : "removed", order);
    return;
  }
  if (event.type === "chat.message.removed") {
    const { conversation, message } = event.data as ChatNotice;
    if (conversation && message) {
      const key = placeKey("chat.conversation", conversation, { kind: "message", id: message });
      // What is still held for the message tells nobody; what was told of it is taken back.
      await holds?.removed(context, key, undefined, "deleted", order);
      await service.withdraw(context, key, "all");
    }
    return;
  }
  if (event.type === "rtc.invitation.answered" || event.type === "rtc.invitation.closed") {
    const { call, invitee } = event.data as Invitation;
    if (!call || !invitee) return;
    const rang = await service.stop(context, {
      recipients: [invitee], app: appOf(event.module), category: "call", key: `call:${call}:ring`, title: { id: "notifications.call.ringing" }, call: { id: call, state: "stopped" },
    });
    // Nobody answered: what rang becomes a missed call, with when it rang, in its reader's zone.
    if (event.type === "rtc.invitation.closed") {
      for (const { user, actor, at } of rang) {
        await service.notify(context, {
          recipients: [user], app: appOf(event.module), category: "call", key: `call:${call}:missed`, includeActor: true,
          title: { id: "notifications.call.missed", params: { actor: { person: actor?.id ?? "" } } },
          body: { id: "notifications.call.missedAt", params: { time: { instant: new Date(at).toISOString(), style: "time" } } },
          link: `/#/meet`, ...(actor ? { actor: actor.id } : {}),
        });
      }
    }
    return;
  }
  const mention = holds && mentionOf(event, order);
  if (mention) {
    await holds.hold(context, mention);
    return;
  }
  const request = requestOf(event);
  if (request) await service.notify(context, request);
}
