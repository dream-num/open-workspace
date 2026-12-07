import { defaultAiBadgeLabel } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformBearer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformMention, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { conversationAt } from "./conversation.ts";
import { botFrameworkScope, entraLogin, graphOrigin, teamsServiceUrl } from "./hosts.ts";
import { entered, id, parsed, record } from "./json.ts";
import { botPrefix } from "./receive.ts";

type Sendable = Extract<PlatformRequest, { kind: "request" }>;
const json = { "content-type": "application/json; charset=utf-8" };
const guid = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;

/**
 * Every message is an Adaptive Card, so that a state can become the next state in place and nothing is read as
 * markup: a `RichTextBlock`'s `TextRun` does not read Markdown, where a message's text and a `TextBlock` do. Each link
 * is a run of its own whose label is its text and whose action opens the address, so neither is parsed. Teams takes
 * cards up to version 1.6; 1.5 is what Teams' own examples of bot cards use.
 */
export function teamsCard(
  text: string,
  links: PlatformAnswer["links"] = [],
  agent?: PlatformReplyTarget["personalAgent"],
  aiDisclosure?: PlatformReplyTarget["aiDisclosure"],
) {
  const run = (value: string, url?: string) => ({ type: "RichTextBlock", inlines: [{ type: "TextRun", text: value,
    ...(url === undefined ? {} : { selectAction: { type: "Action.OpenUrl", url } }) }] });
  const aiBadge = aiDisclosure ? (aiDisclosure.label?.trim() || defaultAiBadgeLabel(aiDisclosure.locale)) : undefined;
  const headerName = agent
    ? (aiBadge ? `${agent.name} · [${aiBadge}]` : agent.name)
    : (aiBadge ? (aiDisclosure?.agentName ? `${aiDisclosure.agentName} · [${aiBadge}]` : `[${aiBadge}]`) : undefined);
  return {
    contentType: "application/vnd.microsoft.card.adaptive",
    content: {
      type: "AdaptiveCard", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", version: "1.5",
      // A link's label is one line.
      body: [...(agent?.image ? [{ type: "Image", url: agent.image, altText: agent.name, size: "Small" }] : []), ...(headerName ? [run(headerName)] : []),
        run(text), ...links.map(link => run(link.text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " "), link.url))],
    },
  };
}

const activity = (target: PlatformReplyTarget, text: string, links?: PlatformAnswer["links"], replyTo?: string) =>
  ({ type: "message", ...(replyTo === undefined ? {} : { replyToId: replyTo }), attachments: [teamsCard(text, links, target.personalAgent, target.aiDisclosure)] });

export function teamsRequests(botUserId?: string) {
  const request = (method: string, url: string, body: object): Sendable => ({
    kind: "request", method, url, authorization: "bearer", headers: json, body: JSON.stringify(body),
  });
  /** Reply to activity, send to conversation, or update activity, at the conversation's own service address. */
  function message(target: PlatformReplyTarget, text: string, links: PlatformAnswer["links"], messageId?: string): PlatformRequest {
    const at = conversationAt(target.conversation);
    // Only a conversation an administrator named by hand can fail this: a mention's is built from a checked address.
    if (!at) return { kind: "unsupported", feature: target.thread === undefined ? "states" : "threads" };
    const activities = `${at.service}v3/conversations/${encodeURIComponent(at.id)}/activities`;
    if (messageId !== undefined) return request("PUT", `${activities}/${encodeURIComponent(messageId)}`, activity(target, text, links));
    if (target.thread !== undefined) return request("POST", `${activities}/${encodeURIComponent(target.thread)}`, activity(target, text, links, target.thread));
    return request("POST", activities, activity(target, text, links));
  }

  return {
    /** Teams has no lookup of a bot. Its id follows from the App ID (`bot`), and the exchange proves the secret. */
    identify: (): PlatformRequest => ({ kind: "unsupported", feature: "identify" }),

    /** A single-tenant bot's token comes from its own tenant, for the Bot Framework's scope (client credentials). */
    authorize(credentials: PlatformCredentials, profile?: "privateChannel"): PlatformCredentialRequest | PlatformFailure {
      const appId = entered(credentials, "appId"), appSecret = entered(credentials, "appSecret"), tenantId = entered(credentials, "tenantId");
      if (!appId || !appSecret || !tenantId || !guid.test(tenantId)) return { failed: "unknown" };
      return { method: "POST", url: `${entraLogin}/${tenantId}/oauth2/v2.0/token`, headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: appId, client_secret: appSecret, scope: profile === "privateChannel" ? `${graphOrigin}/.default` : botFrameworkScope }).toString() };
    },

    /**
     * A message to the speaker alone, in their personal chat with the bot, in Microsoft's two steps: Create
     * Conversation with the speaker's Entra object id as its one member, then Send to Conversation to the id it
     * answers (`pending`), which carries the message and the service address. Teams creates it only where the app is
     * installed for that person, and refuses with 403 otherwise.
     */
    private(target: PlatformReplyTarget, speaker: PlatformSpeaker, text: string): PlatformRequest {
      const at = conversationAt(target.conversation);
      if (speaker.platform !== "teams" || !speaker.user.trim() || !speaker.workspace.trim() || !botUserId || !at) {
        return { kind: "unsupported", feature: "privateReplies" };
      }
      return { ...request("POST", `${at.service}v3/conversations`, { bot: { id: botUserId }, members: [{ id: speaker.user }],
        channelData: { tenant: { id: speaker.workspace } }, tenantId: speaker.workspace, isGroup: false }),
      pending: JSON.stringify({ service: at.service, activity: activity(target, text) }) };
    },

    /** Get Single Member of the conversation, by the speaker's Entra object id, with the bot's bearer. */
    membership(mention: PlatformMention): PlatformRequest {
      const at = conversationAt(mention.conversation);
      if (!at || mention.speaker.platform !== "teams") return { kind: "unsupported", feature: "threads" };
      return { kind: "request", method: "GET", url: `${at.service}v3/conversations/${encodeURIComponent(at.id)}/members/${encodeURIComponent(mention.speaker.user)}`,
        authorization: "bearer", headers: { accept: "application/json" }, body: "" };
    },

    answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
      if (reply.files?.length) return { kind: "unsupported", feature: "files" };
      if (reply.links?.some(link => URL.parse(link.url)?.protocol !== "https:")) return { kind: "unsupported", feature: "links" };
      return message(reply, reply.text, reply.links, messageId);
    },

    state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest => message(target, shown.text, [], messageId),
  };
}

export function teamsBot(credentials: PlatformCredentials): string | undefined {
  const appId = entered(credentials, "appId");
  return appId ? botPrefix + appId : undefined;
}

/** Nothing is looked up, so there is no answer to read. */
export const teamsIdentified = (_response: PlatformResponse): PlatformIdentified => ({ failed: "unknown" });

/** Teams asks for these to be tried again with backoff ("Status codes from agent conversational APIs"). */
const retried = [412, 502, 503, 504];

/** Microsoft Entra answers a refused client with OAuth 2.0's error codes (RFC 6749, 5.2). */
export function teamsAuthorized({ status, body }: PlatformResponse): PlatformBearer {
  if (status === 429) return { failed: "rate_limited" };
  if (status >= 500) return { failed: "unavailable" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (!result) return { failed: "unknown" };
  if (status >= 200 && status < 300) {
    const { access_token: bearer, expires_in: expires } = result;
    return id(bearer) && typeof expires === "number" && Number.isSafeInteger(expires) && expires > 0 ? { bearer, expiresIn: expires } : { failed: "unknown" };
  }
  // A wrong secret, or an app the tenant does not have: the credentials no longer work.
  return { failed: result.error === "invalid_client" || result.error === "unauthorized_client" ? "revoked" : "unknown" };
}

// Teams' error codes from "Status codes from agent conversational APIs". Its words stay here.
const notInConversation = ["BotNotInConversationRoster", "BotDisabledByAdmin", "ConversationBlockedByUser", "ForbiddenOperationException", "ConversationNotFound"];

/** The code of Bot Connector's ErrorResponse, or of the proactive refusal whose message holds its own JSON. */
function refusal(body: Record<string, unknown> | undefined): string | undefined {
  if (record(body?.error) && typeof body.error.code === "string") return body.error.code;
  const inner = typeof body?.message === "string" ? parsed(body.message) : undefined;
  return typeof inner?.subCode === "string" ? inner.subCode : undefined;
}

/** The answer of a call to the Bot Connector service: its JSON body on success, or the reason it was refused. */
function answered({ status, body }: PlatformResponse): Record<string, unknown> | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  if (retried.includes(status)) return { failed: "unavailable" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (status < 200 || status >= 300) {
    const code = refusal(result);
    if ((status === 403 || status === 404) && code !== undefined && (notInConversation.includes(code) || code === "MessageWritesBlocked")) return { failed: "not_in_conversation" };
    return { failed: "unknown" };
  }
  return result ?? { failed: "unknown" };
}

/** A message's id: Reply to Activity, Send to Conversation and Update Activity answer `id`. */
export function teamsSent(response: PlatformResponse): PlatformSent {
  const result = answered(response);
  if ("failed" in result) return result as PlatformFailure;
  return id(result.id) ? { message: result.id } : { failed: "unknown" };
}

/** After Create Conversation: Send to Conversation, to the personal chat it answered, with the message the first step kept. */
export function teamsNext(response: PlatformResponse, request: Sendable): Sendable | PlatformFailure {
  const result = answered(response);
  if ("failed" in result) return result as PlatformFailure;
  const kept = typeof request.pending === "string" ? parsed(request.pending) : undefined;
  const service = typeof kept?.service === "string" ? teamsServiceUrl(kept.service) : undefined;
  if (!id(result.id) || !service || !record(kept?.activity)) return { failed: "unknown" };
  return { kind: "request", method: "POST", url: `${service}v3/conversations/${encodeURIComponent(result.id)}/activities`, authorization: "bearer",
    headers: json, body: JSON.stringify(kept.activity) };
}

/**
 * Get Single Member answers the member, which must be the speaker by their Entra object id, or 404 for someone who is
 * not in the conversation. A 403 because the bot is not in the conversation's roster says the same of this
 * conversation: nobody in it can be shown to be a member, so the mention makes nothing.
 */
export function teamsMember(response: PlatformResponse, mention: PlatformMention): boolean | PlatformFailure {
  if (response.status === 404) return false;
  const result = answered(response);
  if ("failed" in result) return (result as PlatformFailure).failed === "not_in_conversation" ? false : result as PlatformFailure;
  if (!id(result.id)) return { failed: "unknown" };
  return typeof result.aadObjectId === "string" && result.aadObjectId.toLowerCase() === mention.speaker.user.toLowerCase();
}
