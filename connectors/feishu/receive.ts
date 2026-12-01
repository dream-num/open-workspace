import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";
import { parsed } from "./encryption.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const messageEvent = "im.message.receive_v1";

/** These read a delivery that was verified and then opened: its body is the plain event. */
function envelope(delivery: PlatformDelivery) {
  return typeof delivery?.rawBody === "string" ? parsed(delivery.rawBody) : undefined;
}

function header(value: Record<string, unknown> | undefined) {
  return value?.schema === "2.0" && record(value.header) ? value.header : undefined;
}

/** The app the event was sent to, by the App ID its developer console shows. A check of the address names none. */
export function feishuInstallation(delivery: PlatformDelivery): string | undefined {
  const app = header(envelope(delivery))?.app_id;
  return id(app) ? app : undefined;
}

/**
 * Feishu asks that a message be taken once by its `message_id` and not by the event's id, since one message can
 * arrive under two events. Every other event has only its `event_id`.
 */
export function feishuDeliveryId(delivery: PlatformDelivery): string | undefined {
  const value = envelope(delivery), head = header(value);
  if (!head) return undefined;
  if (head.event_type === messageEvent) {
    const message = record(value!.event) ? value!.event.message : undefined;
    if (record(message) && id(message.message_id)) return message.message_id;
  }
  return id(head.event_id) ? head.event_id : undefined;
}

interface Mentioned { key: string; name: string; openId?: string }

function mentioned(list: unknown): Mentioned[] | undefined {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return undefined;
  const found: Mentioned[] = [];
  for (const entry of list) {
    if (!record(entry) || !id(entry.key)) return undefined;
    const openId = record(entry.id) && id(entry.id.open_id) ? entry.id.open_id : undefined;
    found.push({ key: entry.key, name: typeof entry.name === "string" ? entry.name : "", openId });
  }
  return found;
}

/** A rich text message as plain lines: its title, then each paragraph's text, links by their text and mentions by their key. */
function postText(content: Record<string, unknown>): string | undefined {
  if (!Array.isArray(content.content)) return undefined;
  const lines: string[] = typeof content.title === "string" && content.title ? [content.title] : [];
  for (const paragraph of content.content) {
    if (!Array.isArray(paragraph)) return undefined;
    let line = "";
    for (const part of paragraph) {
      if (!record(part)) return undefined;
      if (part.tag === "at") line += typeof part.user_id === "string" ? part.user_id : "";
      else if (part.tag === "text" || part.tag === "a" || part.tag === "code_block") line += typeof part.text === "string" ? part.text : "";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function messageText(message: Record<string, unknown>): string | undefined | false {
  if (message.message_type !== "text" && message.message_type !== "post") return false;
  const content = typeof message.content === "string" ? parsed(message.content) : undefined;
  if (!content) return undefined;
  if (message.message_type === "post") return postText(content);
  return typeof content.text === "string" ? content.text : undefined;
}

/** Feishu writes a mention into the text as a key, `@_user_1`, and names who it stands for beside the message. */
function named(text: string, mentions: Mentioned[]): string {
  // The longest key first, so that `@_user_1` does not take the start of `@_user_10`.
  for (const { key, name } of [...mentions].sort((a, b) => b.key.length - a.key.length)) text = text.replaceAll(key, "@" + name);
  return text;
}

export function readFeishu(delivery: PlatformDelivery, botUserId?: string, platform = "feishu"): PlatformEvent {
  const value = envelope(delivery);
  if (!value) return { kind: "ignored", reason: "unreadable" };
  if (value.type === "url_verification") {
    return id(value.challenge) ? { kind: "challenge", challenge: value.challenge } : { kind: "ignored", reason: "incomplete" };
  }
  const head = header(value);
  // An event of the older schema has no header. The workspace subscribes to none of them.
  if (!head || head.event_type !== messageEvent) return { kind: "ignored", reason: "not_a_mention" };
  const { event } = value;
  if (!record(event) || !record(event.sender) || !record(event.message)) return { kind: "ignored", reason: "incomplete" };
  const { sender, message } = event;
  if (!botUserId) return { kind: "ignored", reason: "incomplete" };
  const speaker = record(sender.sender_id) ? sender.sender_id.open_id : undefined;
  if (sender.sender_type === undefined) return { kind: "ignored", reason: "incomplete" };
  if (sender.sender_type !== "user" || speaker === botUserId) return { kind: "ignored", reason: "from_a_bot" };
  // The installation is the app. The tenant it runs in is the event's, and a speaker of another tenant is outside it.
  const installation = head.app_id, tenant = head.tenant_key, workspace = sender.tenant_key;
  if (!id(installation) || !id(tenant) || !id(workspace)) return { kind: "ignored", reason: "incomplete" };
  if (workspace !== tenant) return { kind: "ignored", reason: "outside_installation" };
  const mentions = mentioned(message.mentions);
  if (!mentions) return { kind: "ignored", reason: "incomplete" };
  if (message.chat_type !== "p2p" && message.chat_type !== "group") return { kind: "ignored", reason: "incomplete" };
  // A message written to the bot directly needs no mention. In a group only one that names the bot is for it.
  if (message.chat_type === "group" && !mentions.some(entry => entry.openId === botUserId)) return { kind: "ignored", reason: "not_a_mention" };
  const text = messageText(message);
  if (text === false) return { kind: "ignored", reason: "not_a_mention" };
  const sentAt = typeof message.create_time === "string" && /^\d{1,16}$/.test(message.create_time) ? Number(message.create_time) : undefined;
  if (text === undefined || !id(speaker) || !id(message.chat_id) || !id(message.message_id) || sentAt === undefined) {
    return { kind: "ignored", reason: "incomplete" };
  }
  return { kind: "mention", mention: {
    installation, speaker: { platform, workspace, user: speaker }, text: named(text, mentions),
    // An answer is a reply to the message that asked, which also keeps it inside that message's topic.
    conversation: message.chat_id, thread: message.message_id, deliveryId: message.message_id, sentAt, ...(message.chat_type === "p2p" && { directMessage: true }),
  } };
}
