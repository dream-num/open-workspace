import { defaultAiBadgeLabel, isChineseLocale } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformBearer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { entered, parsed } from "./encryption.ts";
import { feishuHosts, type FeishuPlatform } from "./hosts.ts";

type Sendable = Extract<PlatformRequest, { kind: "request" }>;
type Reason = PlatformFailure["failed"];
const json = { "content-type": "application/json; charset=utf-8" };
const messages = "/open-apis/im/v1/messages";

/**
 * A card's rich text reads Markdown, and a link's label is data. Markdown and its HTML are written in ASCII
 * punctuation, so each such character becomes the numbered entity Feishu documents for this, and a line break or
 * other control character becomes a space.
 */
export function cardLabel(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/[!-/:-@[-`{-~]/g, character => `&#${character.charCodeAt(0)};`);
}

/**
 * One card for an answer and for a state, so that a state can become the next state in place. The text is a plain
 * text element, which Feishu shows as written. Each link is a rich text element of its own whose address is a field
 * and not Markdown. `update_multi` makes the card one that changes for everyone who sees it, which updating requires.
 */
function card(
  text: string,
  links: PlatformAnswer["links"] = [],
  agent?: PlatformReplyTarget["personalAgent"],
  aiDisclosure?: PlatformReplyTarget["aiDisclosure"],
  actionUrl?: string,
): string {
  const zh = isChineseLocale(aiDisclosure?.locale);
  const badgeText = aiDisclosure ? (aiDisclosure.label?.trim() || defaultAiBadgeLabel(aiDisclosure.locale)) : undefined;
  const headerTitle = agent?.name
    ?? (aiDisclosure ? (aiDisclosure.agentName?.trim() || (zh ? "AI 秘书" : "AI Assistant")) : undefined);
  const header = headerTitle
    ? {
        title: { tag: "plain_text", content: headerTitle },
        ...(badgeText ? { text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: badgeText }, color: "blue" }] } : {}),
      }
    : undefined;
  return JSON.stringify({
    config: { update_multi: true },
    ...(header && { header }),
    elements: [
      { tag: "div", text: { tag: "plain_text", content: text } },
      ...(actionUrl ? [{ tag: "markdown", content: "[Open Workspace]($urlVal)", href: { urlVal: { url: actionUrl } } }] : []),
      ...links.map(link => ({ tag: "markdown", content: `[${cardLabel(link.text)}]($urlVal)`, href: { urlVal: { url: link.url } } })),
    ],
  });
}

export function feishuRequests(platform: FeishuPlatform) {
  const host = feishuHosts[platform];
  const request = (method: string, path: string, body?: object): Sendable => ({
    kind: "request", method, url: host + path, authorization: "bearer", headers: body ? json : {}, body: body ? JSON.stringify(body) : "",
  });

  function message(target: PlatformReplyTarget, content: string, messageId?: string): PlatformRequest {
    if (messageId !== undefined) return request("PATCH", `${messages}/${encodeURIComponent(messageId)}`, { content });
    if (target.thread !== undefined) return request("POST", `${messages}/${encodeURIComponent(target.thread)}/reply`, { content, msg_type: "interactive" });
    return request("POST", `${messages}?receive_id_type=chat_id`, { receive_id: target.conversation, msg_type: "interactive", content });
  }

  return {
    /** The bot's `open_id` is what a mention of it carries. */
    identify: (): PlatformRequest => request("GET", "/open-apis/bot/v3/info"),

    authorize(credentials: PlatformCredentials): PlatformCredentialRequest | PlatformFailure {
      const appId = entered(credentials, "appId"), appSecret = entered(credentials, "appSecret");
      if (appId === undefined || appSecret === undefined) return { failed: "unknown" };
      return { method: "POST", url: host + "/open-apis/auth/v3/tenant_access_token/internal", headers: json,
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }) };
    },

    /** A message of the bot's own to the speaker alone, in their conversation with the bot. */
    private(target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string): PlatformRequest {
      if (speaker.platform !== platform || !speaker.user.trim()) return { kind: "unsupported", feature: "privateReplies" };
      return request("POST", `${messages}?receive_id_type=open_id`, { receive_id: speaker.user, msg_type: "interactive", content: card(text, [], target.personalAgent, target.aiDisclosure, target.actionUrl) });
    },

    answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
      if (reply.files?.length) return { kind: "unsupported", feature: "files" };
      if (reply.links?.some(link => URL.parse(link.url)?.protocol !== "https:")) return { kind: "unsupported", feature: "links" };
      return message(reply, card(reply.text, reply.links, reply.personalAgent, reply.aiDisclosure), messageId);
    },

    state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest => message(target, card(shown.text, [], target.personalAgent, target.aiDisclosure, target.actionUrl), messageId),
  };
}

// Feishu answers a refusal with a number in the body, often under HTTP 400. Its words stay here.
export const sendRefusals: Record<number, Reason> = {
  99991400: "rate_limited", 230020: "rate_limited", 1000004: "rate_limited", 1000005: "rate_limited",
  230002: "not_in_conversation", 232009: "not_in_conversation",
  // The app was disabled or removed from the tenant. A bearer that merely ran out is `unknown`: the next one is asked for.
  99991662: "revoked", 99991673: "revoked",
  // The app was not granted a scope the request needs (Feishu's general error codes): its scopes are added, and a
  // version released again.
  99991672: "missing_permission",
};
const credentialRefusals: Record<number, Reason> = {
  ...sendRefusals,
  10014: "revoked", 10015: "revoked", 20002: "revoked", 99991543: "revoked",
};

export function answered({ status, body }: PlatformResponse, refusals: Record<number, Reason>): { data: Record<string, unknown> } | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (!result || typeof result.code !== "number") return { failed: "unknown" };
  if (result.code === 0) return status >= 200 && status < 300 ? { data: result } : { failed: "unknown" };
  return { failed: Object.hasOwn(refusals, result.code) ? refusals[result.code] : "unknown" };
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function feishuIdentified(response: PlatformResponse): PlatformIdentified {
  const result = answered(response, sendRefusals);
  if ("failed" in result) return result;
  const { bot } = result.data;
  return record(bot) && id(bot.open_id) ? { botUserId: bot.open_id } : { failed: "unknown" };
}

export function feishuAuthorized(response: PlatformResponse): PlatformBearer {
  const result = answered(response, credentialRefusals);
  if ("failed" in result) return result;
  const { tenant_access_token: bearer, expire } = result.data;
  return id(bearer) && typeof expire === "number" && Number.isSafeInteger(expire) && expire > 0 ? { bearer, expiresIn: expire } : { failed: "unknown" };
}

/** Feishu answers an updated card with no message. The id is the one the request was built for. */
function updated(request?: Sendable): string | undefined {
  if (request?.method !== "PATCH") return undefined;
  const path = URL.parse(request.url)?.pathname;
  if (!path?.startsWith(messages + "/")) return undefined;
  const segment = path.slice(messages.length + 1);
  if (!segment || segment.includes("/")) return undefined;
  try { return decodeURIComponent(segment); }
  catch { return undefined; }
}

export function feishuSent(response: PlatformResponse, request?: Sendable): PlatformSent {
  const result = answered(response, sendRefusals);
  if ("failed" in result) return result;
  const { data } = result.data;
  const message = record(data) && id(data.message_id) ? data.message_id : updated(request);
  return message ? { message } : { failed: "unknown" };
}
