import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";
import { parseTimestampMs, verifiedCorpHeader } from "./crypto.ts";
import { parseWecomStanceAction } from "./stances.ts";
import { parseWecomXml } from "./xml.ts";

/** Prefix distinguishing 1-on-1 direct app conversations (`user:<UserId>`) from group chats (`<ChatId>`). */
export const directConversation = "user:";

const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function verifiedCorp(delivery: PlatformDelivery): string | undefined {
  if (!delivery?.headers) return undefined;
  for (const [key, value] of Object.entries(delivery.headers)) {
    if (key.toLowerCase() === verifiedCorpHeader && typeof value === "string" && id(value)) return value;
  }
  return undefined;
}

/**
 * The CorpID the opened event was sent to: `<ToUserName>` from standard WeCom XML, or the cryptographically verified
 * `receiveId` attached by `openWecom` for group robot callbacks that omit `<ToUserName>`.
 */
export function wecomInstallation(delivery: PlatformDelivery): string | undefined {
  if (!delivery || typeof delivery.rawBody !== "string") return undefined;
  if (delivery.method === "GET") return undefined;
  const xml = parseWecomXml(delivery.rawBody);
  if (!xml) return undefined;
  if (id(xml.fields.ToUserName)) return xml.fields.ToUserName;
  return verifiedCorp(delivery);
}

/**
 * Unique delivery id used to deduplicate WeCom's retries (WeCom retries up to 3 times if no 200 arrives in 5s):
 * `<MsgId>` for messages, or `event:<FromUserName>:<CreateTime>:<Event>` for event pushes that carry no `<MsgId>`.
 */
export function wecomDeliveryId(delivery: PlatformDelivery): string | undefined {
  if (!delivery || typeof delivery.rawBody !== "string" || delivery.method === "GET") return undefined;
  const xml = parseWecomXml(delivery.rawBody);
  if (!xml) return undefined;
  if (id(xml.fields.MsgId)) return xml.fields.MsgId;
  const from = id(xml.fields.FromUserName) ? xml.fields.FromUserName : xml.children.From?.UserId;
  const createTime = xml.fields.CreateTime;
  const event = xml.fields.Event;
  if (id(from) && id(createTime) && id(event)) {
    const keySuffix = event === "template_card_event" && id(xml.fields.EventKey) ? `:${xml.fields.EventKey}` : "";
    return `event:${from}:${createTime}:${event}${keySuffix}`;
  }
  return undefined;
}

/**
 * Reads an opened WeCom delivery:
 * - `GET` URL verification -> `{ kind: "challenge", challenge }`
 * - `POST` standard self-built app text message (`<FromUserName>`, `<Content>`, optional `<ChatId>`)
 * - `POST` group robot text callback (`<From><UserId>`, `<Text><Content>`, `<ChatId>`, `<ChatType>`)
 */
export function readWecom(delivery: PlatformDelivery, botUserId?: string): PlatformEvent {
  if (!delivery || typeof delivery.rawBody !== "string") return { kind: "ignored", reason: "unreadable" };
  if (delivery.method === "GET") {
    return id(delivery.rawBody) ? { kind: "challenge", challenge: delivery.rawBody } : { kind: "ignored", reason: "incomplete" };
  }
  const xml = parseWecomXml(delivery.rawBody);
  if (!xml) return { kind: "ignored", reason: "unreadable" };

  const msgType = xml.fields.MsgType;
  if (!id(msgType)) return { kind: "ignored", reason: "incomplete" };
  if (msgType === "event" && xml.fields.Event === "template_card_event") {
    const corpId = id(xml.fields.ToUserName) ? xml.fields.ToUserName : verifiedCorp(delivery);
    if (!id(corpId)) return { kind: "ignored", reason: "incomplete" };
    const agentId = xml.fields.AgentID;
    if (id(agentId) && id(botUserId) && agentId !== botUserId) {
      return { kind: "ignored", reason: "outside_installation" };
    }
    const parsedStance = parseWecomStanceAction({ ...xml.fields, ToUserName: corpId }, botUserId);
    return parsedStance ? { kind: "stance", stance: parsedStance } : { kind: "ignored", reason: "not_a_mention" };
  }
  if (msgType !== "text") return { kind: "ignored", reason: "not_a_mention" };

  const corpId = id(xml.fields.ToUserName) ? xml.fields.ToUserName : verifiedCorp(delivery);
  if (!id(corpId)) return { kind: "ignored", reason: "incomplete" };

  // When <AgentID> is present and the installation's app is identified, ignore events meant for another app.
  const agentId = xml.fields.AgentID;
  if (id(agentId) && id(botUserId) && agentId !== botUserId) {
    return { kind: "ignored", reason: "outside_installation" };
  }

  // Speaker: standard app XML uses <FromUserName>; group robot XML uses <From><UserId>.
  const speakerUser = id(xml.fields.FromUserName) ? xml.fields.FromUserName : xml.children.From?.UserId;
  if (!id(speakerUser)) return { kind: "ignored", reason: "incomplete" };
  if (speakerUser === "sys" || (id(botUserId) && speakerUser === botUserId)) {
    return { kind: "ignored", reason: "from_a_bot" };
  }

  // Message text: standard app XML uses <Content>; group robot XML uses <Text><Content>.
  const content = typeof xml.fields.Content === "string"
    ? xml.fields.Content
    : typeof xml.children.Text?.Content === "string"
      ? xml.children.Text.Content
      : undefined;
  const msgId = xml.fields.MsgId;
  const sentAt = id(xml.fields.CreateTime) ? parseTimestampMs(xml.fields.CreateTime) : undefined;
  if (content === undefined || !id(msgId) || sentAt === undefined) {
    return { kind: "ignored", reason: "incomplete" };
  }

  const chatId = xml.fields.ChatId;
  const chatType = xml.fields.ChatType;
  const isGroup = id(chatId) && chatType !== "single";
  const conversation = isGroup ? chatId : directConversation + speakerUser;

  return {
    kind: "mention",
    mention: {
      installation: corpId,
      speaker: { platform: "wecom", workspace: corpId, user: speakerUser },
      text: content.trim(),
      conversation,
      deliveryId: msgId,
      sentAt,
      ...(!isGroup && { directMessage: true }),
    },
  };
}
