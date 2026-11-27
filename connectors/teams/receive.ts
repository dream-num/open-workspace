import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";
import { teamsConversation } from "./conversation.ts";
import { teamsServiceUrl } from "./hosts.ts";
import { id, parsed, record } from "./json.ts";
import { bearerToken } from "./token.ts";

/** A bot's id in Teams is `28:` and its Microsoft App ID. */
export const botPrefix = "28:";

/** The app the token was issued for, which `verify` checked against the installation's App ID. */
export function teamsInstallation(delivery: PlatformDelivery): string | undefined {
  const audience = bearerToken(delivery)?.claims.aud;
  return id(audience) ? audience : undefined;
}

const activityOf = (delivery: PlatformDelivery) => typeof delivery?.rawBody === "string" ? parsed(delivery.rawBody) : undefined;

/**
 * An activity is taken once by its conversation and its id, which a resent activity keeps. Microsoft does not say an
 * activity's id is unique beyond its conversation, so both name it; a line break occurs in neither.
 */
export function teamsDeliveryId(delivery: PlatformDelivery): string | undefined {
  const activity = activityOf(delivery);
  const conversation = activity && record(activity.conversation) ? activity.conversation.id : undefined;
  return activity && id(activity.id) && id(conversation) ? conversation + "\n" + activity.id : undefined;
}

interface Mentioned { text: string; id: string; name: string }

function mentions(entities: unknown): Mentioned[] | undefined {
  if (entities === undefined) return [];
  if (!Array.isArray(entities)) return undefined;
  const found: Mentioned[] = [];
  for (const entity of entities) {
    if (!record(entity) || entity.type !== "mention") continue;
    if (!record(entity.mentioned) || !id(entity.mentioned.id)) return undefined;
    found.push({ text: typeof entity.text === "string" ? entity.text : "", id: entity.mentioned.id,
      name: typeof entity.mentioned.name === "string" ? entity.mentioned.name : "" });
  }
  return found;
}

/** Teams writes a mention into the text as `<at>Name</at>` and names it in `entities`. Each becomes `@` and the name,
 * the longest first, as Microsoft advises reading mentions from the entities and not from the text. */
function named(text: string, mentioned: Mentioned[]): string {
  for (const { text: written, name } of [...mentioned].sort((a, b) => b.text.length - a.text.length)) {
    if (written) text = text.replaceAll(written, "@" + name);
  }
  return text;
}

const conversationTypes = ["personal", "groupChat", "channel"];

export function readTeams(delivery: PlatformDelivery, botUserId?: string): PlatformEvent {
  const activity = activityOf(delivery);
  if (!activity) return { kind: "ignored", reason: "unreadable" };
  // An edited message arrives again as an update. The mention it made was taken when it was first sent.
  if (activity.type === "messageUpdate") return { kind: "ignored", reason: "edited" };
  if (activity.type !== "message") return { kind: "ignored", reason: "not_a_mention" };
  if (!botUserId?.startsWith(botPrefix)) return { kind: "ignored", reason: "incomplete" };
  const { from, recipient, conversation, channelData } = activity;
  if (!record(from) || !record(recipient) || !record(conversation) || !record(channelData) || !record(channelData.tenant)) {
    return { kind: "ignored", reason: "incomplete" };
  }
  if (recipient.id !== botUserId) return { kind: "ignored", reason: "incomplete" };
  if (from.id === botUserId || from.role === "bot" || (typeof from.id === "string" && from.id.startsWith(botPrefix))) return { kind: "ignored", reason: "from_a_bot" };
  // The tenant the conversation belongs to, which `verify` held to the installation's. The speaker is named in it.
  const tenant = channelData.tenant.id;
  if (!id(tenant) || (conversation.tenantId !== undefined && conversation.tenantId !== tenant)) return { kind: "ignored", reason: "incomplete" };
  const mentioned = mentions(activity.entities);
  if (!mentioned || typeof conversation.conversationType !== "string" || !conversationTypes.includes(conversation.conversationType)) {
    return { kind: "ignored", reason: "incomplete" };
  }
  // In a personal chat everything is written to the bot. In a group chat or a channel only a mention of it is.
  if (conversation.conversationType !== "personal" && !mentioned.some(entry => entry.id === botUserId)) return { kind: "ignored", reason: "not_a_mention" };
  const service = teamsServiceUrl(activity.serviceUrl);
  const sentAt = typeof activity.timestamp === "string" ? Date.parse(activity.timestamp) : NaN;
  if (!service || !id(from.aadObjectId) || !id(conversation.id) || !id(activity.id) || typeof activity.text !== "string" || !Number.isSafeInteger(sentAt)) {
    return { kind: "ignored", reason: "incomplete" };
  }
  // The speaker is their Microsoft Entra object id in that tenant. Their name and the Teams-only `29:` id are not read (AGP-060).
  return { kind: "mention", mention: {
    installation: botUserId.slice(botPrefix.length), speaker: { platform: "teams", workspace: tenant, user: from.aadObjectId },
    text: named(activity.text, mentioned).trim(),
    // An answer replies to the message that asked. In a channel the conversation's id names that message's thread.
    conversation: teamsConversation(service, conversation.id), thread: activity.id, deliveryId: conversation.id + "\n" + activity.id, sentAt,
  } };
}
