import { formatChatPlatformDisclosure } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformBearer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { entered } from "./crypto.ts";
import { directConversation } from "./receive.ts";

type Sendable = Extract<PlatformRequest, { kind: "request" }>;
type Reason = PlatformFailure["failed"];

export const wecomHost = "https://qyapi.weixin.qq.com";
const jsonHeaders = { "content-type": "application/json; charset=utf-8" };
const tokenPath = "/cgi-bin/gettoken";
const agentGetPath = "/cgi-bin/agent/get";
const messageSendPath = "/cgi-bin/message/send";
const appchatSendPath = "/cgi-bin/appchat/send";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const numericAgentId = (value: string | undefined): number | undefined => {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
};

function parsedJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return record(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Outbound WeCom request builders. Every non-exchange request declares `authorization: "bearer"`, and the sender
 * appends the cached `access_token` via `bearerQueryParam: "access_token"`.
 */
export function wecomRequests(agentId?: string) {
  const numericAgent = () => {
    const parsed = numericAgentId(agentId);
    if (parsed === undefined) throw new Error("A WeCom app sends nothing before it is identified.");
    return parsed;
  };

  const post = (path: string, body: object): Sendable => ({
    kind: "request", method: "POST", url: wecomHost + path, authorization: "bearer", headers: jsonHeaders, body: JSON.stringify(body),
  });

  const toUser = (user: string, content: string): Sendable => post(messageSendPath, {
    touser: user, msgtype: "text", agentid: numericAgent(), text: { content },
  });

  const toGroup = (chatid: string, content: string): Sendable => post(appchatSendPath, {
    chatid, msgtype: "text", text: { content },
  });

  function message(target: PlatformReplyTarget, content: string, messageId?: string): PlatformRequest {
    if (messageId !== undefined) return { kind: "unsupported", feature: "editAnswer" };
    if (target.thread !== undefined) return { kind: "unsupported", feature: "threads" };
    if (target.conversation.startsWith(directConversation)) {
      return toUser(target.conversation.slice(directConversation.length), content);
    }
    if (target.directMessage) return toUser(target.conversation, content);
    return toGroup(target.conversation, content);
  }

  return {
    /** Verifies the configured `agentId` against the token's app via `cgi-bin/agent/get`. */
    identify(credentials?: PlatformCredentials): PlatformRequest {
      const value = entered(credentials, "agentId");
      if (numericAgentId(value) === undefined) return { kind: "unsupported", feature: "identify" };
      return {
        kind: "request", method: "GET", url: `${wecomHost}${agentGetPath}?agentid=${encodeURIComponent(value!)}`,
        authorization: "bearer", headers: {}, body: "",
      };
    },

    /** Exchanges `corpId` and `secret` for a WeCom `access_token` (valid 7200s, cached by identity's sender). */
    authorize(credentials: PlatformCredentials): PlatformCredentialRequest | PlatformFailure {
      const corpId = entered(credentials, "corpId");
      const secret = entered(credentials, "secret");
      const configuredAgent = entered(credentials, "agentId");
      if (corpId === undefined || secret === undefined || numericAgentId(configuredAgent) === undefined) {
        return { failed: "unknown" };
      }
      return {
        method: "GET",
        url: `${wecomHost}${tokenPath}?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(secret)}`,
        headers: {},
        body: "",
      };
    },

    /** Sends a private message to one speaker through the self-built app (`cgi-bin/message/send`). */
    private(target: PlatformReplyTarget, speaker: PlatformSpeaker, content: string): PlatformRequest {
      if (speaker.platform !== "wecom" || !speaker.user.trim()) return { kind: "unsupported", feature: "privateReplies" };
      const body = target.aiDisclosure ? formatChatPlatformDisclosure(content, { ...target.aiDisclosure, agentName: target.personalAgent?.name ?? target.aiDisclosure.agentName }) : content;
      return toUser(speaker.user, body);
    },

    answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
      if (messageId !== undefined) return { kind: "unsupported", feature: "editAnswer" };
      if (reply.thread !== undefined) return { kind: "unsupported", feature: "threads" };
      if (reply.files?.length) return { kind: "unsupported", feature: "files" };
      if (reply.links?.length) return { kind: "unsupported", feature: "links" };
      const base = reply.personalAgent ? `${reply.personalAgent.name}\n${reply.text}` : reply.text;
      const text = reply.aiDisclosure ? formatChatPlatformDisclosure(reply.text, { ...reply.aiDisclosure, agentName: reply.personalAgent?.name ?? reply.aiDisclosure.agentName }) : base;
      return message(reply, text);
    },

    /** Each task state is posted as a plain text message; WeCom text messages cannot be edited in place. */
    state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest =>
      message(target, target.aiDisclosure ? formatChatPlatformDisclosure(shown.text, { ...target.aiDisclosure, agentName: target.personalAgent?.name ?? target.aiDisclosure.agentName }) : shown.text, messageId),
  };
}

// WeCom API error code mapping (https://developer.work.weixin.qq.com/document/path/90313).
// Expired/invalid access_token (40014, 42001) intentionally maps to `unknown` so the sender drops the cached token
// and exchanges a fresh one on the next request without revoking the installation's secret.
const sendRefusals: Record<number, Reason> = {
  [-1]: "unavailable",
  40001: "revoked",
  40013: "revoked",
  45009: "rate_limited",
  45011: "rate_limited",
  45033: "rate_limited",
  48002: "missing_permission",
  60011: "missing_permission",
  60020: "missing_permission",
  60111: "not_in_conversation",
  81013: "not_in_conversation",
  86003: "not_in_conversation",
  86215: "not_in_conversation",
  86222: "not_in_conversation",
};

const credentialRefusals: Record<number, Reason> = {
  ...sendRefusals,
  41002: "revoked",
  41004: "revoked",
};

const identifyRefusals: Record<number, Reason> = {
  [-1]: "unavailable",
  40001: "revoked",
  40013: "revoked",
  45009: "rate_limited",
  45011: "rate_limited",
  45033: "rate_limited",
  // 40056 (invalid agentid) and 301002 (not allow operate with other agent) fail identification as `unknown`
  // so entering the wrong AgentId is rejected without revoking the app secret.
};

function answered({ status, body }: PlatformResponse, refusals: Record<number, Reason>): { data: Record<string, unknown> } | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  if (status >= 500) return { failed: "unavailable" };
  const result = typeof body === "string" ? parsedJson(body) : undefined;
  if (!result || typeof result.errcode !== "number") return { failed: "unknown" };
  if (result.errcode === 0) return status >= 200 && status < 300 ? { data: result } : { failed: "unknown" };
  return { failed: Object.hasOwn(refusals, result.errcode) ? refusals[result.errcode] : "unknown" };
}

export function wecomAuthorized(response: PlatformResponse): PlatformBearer {
  const result = answered(response, credentialRefusals);
  if ("failed" in result) return result;
  const { access_token: bearer, expires_in: expiresIn } = result.data;
  return id(bearer) && typeof expiresIn === "number" && Number.isSafeInteger(expiresIn) && expiresIn > 0
    ? { bearer, expiresIn }
    : { failed: "unknown" };
}

export function wecomIdentified(response: PlatformResponse): PlatformIdentified {
  const result = answered(response, identifyRefusals);
  if ("failed" in result) return result;
  const rawAgent = result.data.agentid;
  const agent = typeof rawAgent === "number" && Number.isSafeInteger(rawAgent) && rawAgent > 0
    ? String(rawAgent)
    : id(rawAgent) && /^\d+$/.test(rawAgent)
      ? rawAgent
      : undefined;
  return agent !== undefined ? { botUserId: agent } : { failed: "unknown" };
}

export function wecomSent(response: PlatformResponse, request?: Sendable): PlatformSent {
  const result = answered(response, sendRefusals);
  if ("failed" in result) return result;
  // When `touser` is outside the app's visible scope, WeCom returns errcode 0 with a non-empty `invaliduser`.
  if (typeof result.data.invaliduser === "string" && result.data.invaliduser.trim().length > 0) {
    return { failed: "not_in_conversation" };
  }
  if (id(result.data.msgid)) return { message: result.data.msgid };
  // `cgi-bin/appchat/send` answers `{ errcode: 0, errmsg: "ok" }` with no `msgid`.
  if (request && URL.parse(request.url)?.pathname === appchatSendPath) {
    const body = parsedJson(request.body);
    const chatid = id(body?.chatid) ? body.chatid : "chat";
    return { message: `appchat:${chatid}` };
  }
  return { failed: "unknown" };
}
