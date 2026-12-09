import type { PlatformDelivery, PlatformEvent, PlatformPrivateMessage } from "@open-workspace/core/chat-platform";
import { parsed } from "./encryption.ts";
import { parseFeishuStanceAction } from "./stances.ts";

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

export function feishuTenant(delivery: PlatformDelivery): string | undefined {
  const tenant = header(envelope(delivery))?.tenant_key;
  return id(tenant) ? tenant : undefined;
}

const messageId = (value: unknown): value is string => typeof value === "string" && /^om_[A-Za-z0-9]+$/.test(value);
const millis = (value: unknown) => typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : undefined;

/** GET message returns a different resource from the callback. Accept only the original human, tenant, group and ID. */
export function feishuPrivateRevision(data: unknown, original: PlatformPrivateMessage): { change?: PlatformPrivateMessage } {
  if (original.change || !record(data) || !Array.isArray(data.items) || data.items.length !== 1) return {};
  const item = data.items[0];
  if (!record(item) || item.message_id !== original.message || item.chat_id !== original.conversation ||
      !record(item.sender) || item.sender.sender_type !== "user" || item.sender.id_type !== "open_id" ||
      item.sender.id !== original.speaker.user || item.sender.tenant_key !== original.speaker.workspace) return {};
  const at = millis(item.update_time);
  if (at === undefined || at <= original.sentAt) return {};
  const common = { installation: original.installation, conversation: original.conversation, message: original.message, sentAt: at, sequence: at };
  if (item.deleted === true) return { change: { ...common, change: "remove", text: "" } };
  if (item.updated !== true || item.deleted !== false || item.msg_type !== "text" || !record(item.body) || typeof item.body.content !== "string") return {};
  const content = parsed(item.body.content), mentions = mentioned(item.mentions);
  if (!content || typeof content.text !== "string" || !content.text.trim() || !mentions) return {};
  let text = content.text;
  for (const mention of mentions) text = text.replaceAll(mention.key, "@…");
  return { change: { ...common, change: "edit", text, speaker: original.speaker } };
}

/** Receives signed plain-text group messages only after the installation and the named workspace space opt in. */
export function feishuPrivateMessage(delivery: PlatformDelivery, platform: string, bot?: string): PlatformPrivateMessage | undefined {
  const value = envelope(delivery), head = header(value);
  if (!bot || !head || !id(head.app_id) || !id(head.tenant_key) || !record(value?.event)) return;
  const event = value.event, group = (key: unknown): key is string => typeof key === "string" && /^oc_[A-Za-z0-9]+$/.test(key);
  if (head.event_type === "im.message.recalled_v1") {
    const at = millis(event.recall_time);
    if (!messageId(event.message_id) || !group(event.chat_id) || at === undefined) return;
    return { installation: head.app_id, conversation: event.chat_id, message: event.message_id, sentAt: at, sequence: at, text: "", change: "remove" };
  }
  const sender = event.sender, message = event.message;
  if (head.event_type !== messageEvent || !record(message) || message.chat_type !== "group" || !group(message.chat_id) ||
      message.message_type !== "text" || !record(sender) || sender.sender_type !== "user" || sender.tenant_key !== head.tenant_key ||
      !record(sender.sender_id) || !id(sender.sender_id.open_id) || !/^ou_[A-Za-z0-9]+$/.test(sender.sender_id.open_id) || sender.sender_id.open_id === bot ||
      !messageId(message.message_id)) return;
  const mentions = mentioned(message.mentions);
  if (!mentions || mentions.some(mention => mention.openId === bot)) return;
  const at = millis(message.create_time), body = messageText(message);
  if (at === undefined || typeof body !== "string" || !body.trim()) return;
  const root = message.root_id || message.parent_id;
  if (root && !messageId(root)) return;
  let text = body;
  for (const mention of mentions) text = text.replaceAll(mention.key, "@…");
  return { installation: head.app_id, conversation: message.chat_id, message: message.message_id, text, sentAt: at,
    ...(typeof root === "string" && root && root !== message.message_id ? { thread: root } : {}), speaker: { platform, workspace: head.tenant_key, user: sender.sender_id.open_id } };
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
  if (head?.event_type === "card.action.trigger") {
    const parsedStance = parseFeishuStanceAction(value, platform === "lark" ? "lark" : "feishu", botUserId);
    return parsedStance ? { kind: "stance", stance: parsedStance } : { kind: "ignored", reason: "not_a_mention" };
  }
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
