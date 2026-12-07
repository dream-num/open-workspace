import { defaultAiBadgeLabel } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformFailure, PlatformIdentified, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { contentLimit, discordApi, userAgent } from "./api.ts";

type Request = Extract<PlatformRequest, { kind: "request" }>;

const headers = { "content-type": "application/json", "user-agent": userAgent };
export const request = (method: string, path: string, body?: object, pending?: string): Request =>
  ({ kind: "request", method, url: discordApi + path, authorization: "bearer", headers: { ...headers }, body: body ? JSON.stringify(body) : "", ...(pending === undefined ? {} : { pending }) });
export const get = (path: string) => request("GET", path);
const segment = (value: string) => encodeURIComponent(value);
// Nobody is notified by what the bot writes: no user, role or everyone is pinged, the person replied to neither.
export const quiet = { parse: [] as string[], replied_user: false };

/** Every ASCII punctuation character written literally: a backslash keeps Discord's Markdown and mentions from reading it. */
export const literal = (text: string) => text.replace(/\r?\n/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");

/** At most the limit, cut between characters and ended with an ellipsis. */
export function within(text: string, limit: number) {
  if (text.length <= limit) return text;
  let cut = "";
  for (const character of text) {
    if (cut.length + character.length > limit - 1) break;
    cut += character;
  }
  return cut + "…";
}

/** The text, then each link on a line of its own: its label written literally and its address in angle brackets, which
 * Discord shows as a link without a preview. The text gives way where the whole would pass the limit. */
function content(text: string, links: PlatformAnswer["links"] = []) {
  const lines = links.map(link => `${literal(link.text)}: <${link.url}>`);
  const tail = lines.length ? "\n" + lines.join("\n") : "";
  return within(text, Math.max(1, contentLimit - tail.length)) + tail;
}

function messageContent(target: PlatformReplyTarget, text: string, links?: PlatformAnswer["links"]) {
  const aiBadge = target.aiDisclosure ? (target.aiDisclosure.label?.trim() || defaultAiBadgeLabel(target.aiDisclosure.locale)) : undefined;
  const authorName = target.personalAgent
    ? (aiBadge ? `${target.personalAgent.name} [${aiBadge}]` : target.personalAgent.name)
    : (aiBadge ? `${target.aiDisclosure?.agentName ? `${target.aiDisclosure.agentName} ` : ""}[${aiBadge}]` : undefined);
  return {
    content: content(text, links),
    allowed_mentions: quiet,
    ...(authorName && {
      embeds: [{
        author: { name: authorName, ...(target.personalAgent?.image !== undefined ? { icon_url: target.personalAgent.image } : {}) },
      }],
    }),
  };
}

function message(target: PlatformReplyTarget, text: string, messageId?: string, links?: PlatformAnswer["links"]): Request {
  const body = messageContent(target, text, links);
  if (messageId !== undefined) return request("PATCH", `/channels/${segment(target.conversation)}/messages/${segment(messageId)}`, body);
  // A reply to the message that asked, in its channel or thread; sent as a plain message if that one was removed.
  return request("POST", `/channels/${segment(target.conversation)}/messages`,
    { ...body, ...(target.thread ? { message_reference: { message_id: target.thread, fail_if_not_exists: false } } : {}) });
}

export const discordRequests = {
  identify: () => request("GET", "/users/@me"),
  /** A message to the speaker alone: the conversation with them is opened first, and the message is sent there (`next`). */
  private: (target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string) =>
    request("POST", "/users/@me/channels", { recipient_id: speaker.user }, JSON.stringify(messageContent(target, text))),
  answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
    if (reply.files?.length) return { kind: "unsupported", feature: "files" };
    for (const link of reply.links ?? []) {
      if (URL.parse(link.url)?.protocol !== "https:") return { kind: "unsupported", feature: "links" };
    }
    const links = reply.links?.map(link => ({ text: link.text, url: new URL(link.url).href }));
    return message(reply, reply.text, messageId, links);
  },
  state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest => message(target, shown.text, messageId),
};

/** Where the Gateway is, for the bot's token, and how many sessions it may still start. */
export const gatewayRequest = () => request("GET", "/gateway/bot");
/** The application of the bot's token, which says whether anyone may add the bot to a server (`bot_public`). */
export const applicationRequest = () => request("GET", "/applications/@me");
/** Whether a person is a member of a server: Get Guild Member needs no privileged intent. */
export const memberRequest = (guild: string, user: string) => request("GET", `/guilds/${segment(guild)}/members/${segment(user)}`);

/** `true` where anyone may add the bot, `false` where only its owner may, nothing where the answer says neither. */
export function publicBot(response: PlatformResponse): boolean | undefined {
  if (response.status !== 200) return undefined;
  const value = json(response)?.bot_public;
  return typeof value === "boolean" ? value : undefined;
}

/** A member (200), not one (404: unknown member or server), or not known now (anything else). */
export function membership(response: PlatformResponse): boolean | undefined {
  if (response.status === 200) return true;
  if (response.status === 404) return false;
  return undefined;
}

export function json(response: PlatformResponse): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(response.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Discord's refusals, by the HTTP status and the JSON code of its answer. */
export function refusal(response: PlatformResponse): PlatformFailure {
  if (response.status === 429) return { failed: "rate_limited" };
  // 40001 (unauthorized): the token is not accepted, which is what Discord answers a reset or removed one.
  if (response.status === 401) return { failed: "revoked" };
  const code = json(response)?.code;
  // 10003 unknown channel, 50001 missing access, 50007 cannot send messages to this user, 50013 lacks permissions.
  if (code === 10003 || code === 50001 || code === 50007 || code === 50013) return { failed: "not_in_conversation" };
  return { failed: "unknown" };
}

const isId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

export function discordIdentified(response: PlatformResponse): PlatformIdentified {
  if (response.status !== 200) return refusal(response);
  const id = json(response)?.id;
  return isId(id) ? { botUserId: id } : { failed: "unknown" };
}

export function discordSent(response: PlatformResponse): PlatformSent {
  if (response.status !== 200 && response.status !== 201) return refusal(response);
  const id = json(response)?.id;
  return isId(id) ? { message: id } : { failed: "unknown" };
}

/** The conversation with the speaker is open: the message waiting in `pending` is sent there. */
export function discordNext(response: PlatformResponse, opened: Request): Request | PlatformFailure {
  if (response.status !== 200 && response.status !== 201) return refusal(response);
  const channel = json(response)?.id;
  if (!isId(channel) || opened.pending === undefined) return { failed: "unknown" };
  return { kind: "request", method: "POST", url: `${discordApi}/channels/${channel}/messages`, authorization: "bearer", headers: { ...headers }, body: opened.pending };
}

export interface GatewayAnswer { url: string; remaining: number; resetAfter: number }
/** Reads `GET /gateway/bot`: its `url` and `session_start_limit`. */
export function gatewayAnswer(response: PlatformResponse): GatewayAnswer | PlatformFailure {
  if (response.status !== 200) return refusal(response);
  const body = json(response);
  const limit = body?.session_start_limit as Record<string, unknown> | undefined;
  if (typeof body?.url !== "string" || typeof limit?.remaining !== "number" || typeof limit.reset_after !== "number") return { failed: "unknown" };
  return { url: body.url, remaining: limit.remaining, resetAfter: limit.reset_after };
}
