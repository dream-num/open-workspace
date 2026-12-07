import { formatChatPlatformDisclosure } from "@open-workspace/core/ai-disclosure";
import type { PlatformAnswer, PlatformBearer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformMention, PlatformReplyTarget, PlatformRequest, PlatformResponse, PlatformSent, PlatformSpeaker, PlatformState } from "@open-workspace/core/chat-platform";
import { directConversation } from "./receive.ts";
import { entered, id, parsed } from "./values.ts";

type Sendable = Extract<PlatformRequest, { kind: "request" }>;
type Reason = PlatformFailure["failed"];

export const dingtalkHost = "https://api.dingtalk.com";
const json = { "content-type": "application/json" };
const toPeople = "/v1.0/robot/oToMessages/batchSend";
const toGroup = "/v1.0/robot/groupMessages/send";
const robotQuery = "/v1.0/robot/plugins/query";
const groupMembers = "/v1.0/im/innerGroups/members/query";
/** The page of a group's members asked for at once. DingTalk's SDK gives 200 as the example of a page of group members. */
export const memberPage = 200;

/**
 * Plain text, `sampleText`, for every message: DingTalk shows it as written. Its Markdown and its cards read the text
 * as Markdown, with no published way to write a character literally, so no answer is sent as either.
 */
const text = (content: string) => ({ msgKey: "sampleText", msgParam: JSON.stringify({ content }) });

/** `robotCode` is the bot's id, which identification gave: every robot call names the robot it sends as. */
export function dingtalkRequests(robotCode?: string) {
  const request = (path: string, body: object): Sendable => ({
    kind: "request", method: "POST", url: dingtalkHost + path, authorization: "bearer", headers: json, body: JSON.stringify(body),
  });
  const robot = () => {
    if (!robotCode) throw new Error("A DingTalk robot sends nothing before it is identified.");
    return robotCode;
  };
  const toUser = (user: string, content: string) => request(toPeople, { robotCode: robot(), userIds: [user], ...text(content) });

  function message(target: PlatformReplyTarget, content: string, messageId?: string): PlatformRequest {
    // A robot's message is not edited and does not reply to another message: DingTalk offers neither for plain messages.
    if (messageId !== undefined) return { kind: "unsupported", feature: "editAnswer" };
    if (target.thread !== undefined) return { kind: "unsupported", feature: "threads" };
    if (target.conversation.startsWith(directConversation)) return toUser(target.conversation.slice(directConversation.length), content);
    return request(toGroup, { robotCode: robot(), openConversationId: target.conversation, ...text(content) });
  }

  return {
    /** A query of the robot that changes nothing: it answers only for the app's own robot code, which then is the bot's id. */
    identify(credentials?: PlatformCredentials): PlatformRequest {
      const code = entered(credentials, "robotCode");
      return code === undefined ? { kind: "unsupported", feature: "identify" } : request(robotQuery, { robotCode: code });
    },

    authorize(credentials: PlatformCredentials): PlatformCredentialRequest | PlatformFailure {
      const clientId = entered(credentials, "clientId"), clientSecret = entered(credentials, "clientSecret");
      // Without the robot code there is nothing to send as, so no bearer is asked for.
      if (clientId === undefined || clientSecret === undefined || entered(credentials, "robotCode") === undefined) return { failed: "unknown" };
      return { method: "POST", url: dingtalkHost + "/v1.0/oauth2/accessToken", headers: json, body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }) };
    },

    /** Whether the speaker is in the group, asked of DingTalk's query of an internal group's members with the speaker's userId. */
    membership(mention: PlatformMention): PlatformRequest {
      const { conversation, speaker } = mention;
      if (speaker?.platform !== "dingtalk" || !id(speaker.user) || !id(conversation)) return { kind: "unsupported", feature: "threads" };
      if (conversation.startsWith(directConversation)) return { kind: "unsupported", feature: "directMessages" };
      return request(groupMembers, { openConversationId: conversation, userId: speaker.user, maxResults: memberPage });
    },

    /** The robot's own message to the speaker alone, in their conversation with the robot. */
    private(target: PlatformReplyTarget, speaker: PlatformSpeaker, content: string): PlatformRequest {
      if (speaker.platform !== "dingtalk" || !speaker.user.trim()) return { kind: "unsupported", feature: "privateReplies" };
      const body = target.aiDisclosure ? formatChatPlatformDisclosure(content, { ...target.aiDisclosure, agentName: target.personalAgent?.name ?? target.aiDisclosure.agentName }) : content;
      return toUser(speaker.user, body);
    },

    answer(reply: PlatformAnswer, messageId?: string): PlatformRequest {
      if (messageId !== undefined) return { kind: "unsupported", feature: "editAnswer" };
      if (reply.thread !== undefined) return { kind: "unsupported", feature: "threads" };
      if (reply.files?.length) return { kind: "unsupported", feature: "files" };
      if (reply.links?.length) return { kind: "unsupported", feature: "links" };
      const base = reply.personalAgent ? reply.personalAgent.name + "\n" + reply.text : reply.text;
      const body = reply.aiDisclosure ? formatChatPlatformDisclosure(reply.text, { ...reply.aiDisclosure, agentName: reply.personalAgent?.name ?? reply.aiDisclosure.agentName }) : base;
      return message(reply, body);
    },

    /** Each state is a message of its own, since a robot's message cannot be changed. */
    state: (target: PlatformReplyTarget, shown: PlatformState, messageId?: string): PlatformRequest =>
      message(target, target.aiDisclosure ? formatChatPlatformDisclosure(shown.text, { ...target.aiDisclosure, agentName: target.personalAgent?.name ?? target.aiDisclosure.agentName }) : shown.text, messageId),
  };
}

// DingTalk refuses a send with an error code in the body, under HTTP 400. Its words stay here.
const sendRefusals: Record<string, Reason> = {
  "send.byToken.tooFast": "rate_limited", "send.too.fast": "rate_limited", "too.many.group": "rate_limited", "too.many.people": "rate_limited",
  "group.disbanded": "not_in_conversation", "bot.stopped": "not_in_conversation", "bot.forbidden.sendMessage": "not_in_conversation",
  "invalidParameter.robotCode.empty": "not_in_conversation", "miss.openConversationId": "not_in_conversation", "invalid.openConversationId": "not_in_conversation",
  "conversation.org.notMatch": "not_in_conversation", "staffId.notExisted": "not_in_conversation", "robot.oto.notExist": "not_in_conversation",
  "chatbotId.notAllow.sendOTO": "not_in_conversation",
  // The robot is not the app's, no longer exists or was stopped. An access token that ran out is `unknown`: the next one is asked for.
  "invalidParameter.robotCode.auth": "revoked", "invalidParameter.robotCode.notExsit": "revoked", "template.not.existed": "revoked", "template.stopped": "revoked",
};

function answered({ status, body }: PlatformResponse, refusals: Record<string, Reason>): { data: Record<string, unknown> } | PlatformFailure {
  if (status === 429) return { failed: "rate_limited" };
  const result = typeof body === "string" ? parsed(body) : undefined;
  if (!result) return { failed: "unknown" };
  if (status >= 200 && status < 300) return { data: result };
  return { failed: typeof result.code === "string" && Object.hasOwn(refusals, result.code) ? refusals[result.code] : "unknown" };
}

function path(request?: Sendable): string | undefined {
  return request && URL.parse(request.url)?.pathname;
}

/** The robot query answers its list of quick entries, empty or not, and not the robot: its code is the one the request named. */
export function dingtalkIdentified(response: PlatformResponse, request?: Sendable): PlatformIdentified {
  // A robot code that is not the app's is refused as such, and the administrator enters it again.
  const result = answered(response, {});
  if ("failed" in result) return result;
  const asked = path(request) === robotQuery && typeof request?.body === "string" ? parsed(request.body)?.robotCode : undefined;
  return Array.isArray(result.data.pluginInfoList) && id(asked) ? { botUserId: asked } : { failed: "unknown" };
}

export function dingtalkAuthorized(response: PlatformResponse): PlatformBearer {
  const result = answered(response, { invalidClientIdOrSecret: "revoked" });
  if ("failed" in result) return result;
  const { accessToken, expireIn } = result.data;
  return id(accessToken) && typeof expireIn === "number" && Number.isSafeInteger(expireIn) && expireIn > 0 ? { bearer: accessToken, expiresIn: expireIn } : { failed: "unknown" };
}

const listed = (value: unknown) => Array.isArray(value) && value.length > 0;

export function dingtalkSent(response: PlatformResponse, request?: Sendable): PlatformSent {
  const result = answered(response, sendRefusals);
  if ("failed" in result) return result;
  const { processQueryKey, invalidStaffIdList, flowControlledStaffIdList } = result.data;
  // A message to people is answered with success and the people it did not reach. It goes to one person here.
  if (path(request) === toPeople || invalidStaffIdList !== undefined || flowControlledStaffIdList !== undefined) {
    if (listed(flowControlledStaffIdList)) return { failed: "rate_limited" };
    if (listed(invalidStaffIdList)) return { failed: "not_in_conversation" };
  }
  return id(processQueryKey) ? { message: processQueryKey } : { failed: "unknown" };
}

/**
 * A member is the speaker whose userId DingTalk lists among the group's. A page that does not list them while more
 * follow tells nothing, and is not read as a no: nothing is handed over, and the post is not taken.
 */
export function dingtalkMember(response: PlatformResponse, mention: PlatformMention): boolean | PlatformFailure {
  const result = answered(response, {});
  if ("failed" in result) return result;
  const { userIds, hasMore } = result.data;
  if (!Array.isArray(userIds) || !userIds.every(id)) return { failed: "unknown" };
  if (userIds.includes(mention.speaker.user)) return true;
  return hasMore === true ? { failed: "unknown" } : false;
}

/** A direct conversation is addressed by the speaker's own userId, so it is theirs and nobody else's. */
export function dingtalkOwnConversation(mention: PlatformMention): boolean {
  return mention.speaker?.platform === "dingtalk" && id(mention.speaker.user) && mention.conversation === directConversation + mention.speaker.user;
}

export type { Sendable };
